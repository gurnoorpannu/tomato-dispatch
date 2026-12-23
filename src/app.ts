import cors from '@fastify/cors'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import Fastify, { type FastifyRequest } from 'fastify'
import {
  hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider,
} from 'fastify-type-provider-zod'
import { z } from 'zod'
import { actorOf, identify, login, register, requireRole, type Role } from './auth.ts'
import { config } from './config.ts'
import { one, pool, rows } from './db.ts'
import { analyseDelay, delayReport } from './delays.ts'
import { acceptOffer, declineOffer, liveOffers } from './dispatch.ts'
import { AppError, forbidden, isOutage, notFound } from './errors.ts'
import { demoFinished, startDemo } from './demo.ts'
import { createEvalActors } from './evalActors.ts'
import { live } from './live.ts'
import { positionOf, recordPing } from './locations.ts'
import { invariants, stats } from './ops.ts'
import { changeStatus, createOrder, listOrders, STATUSES, viewOrder } from './orders.ts'
import { handleWebhook } from './payments.ts'
import { redis } from './redis.ts'
import * as S from './schemas.ts'
import { streamOrder } from './sse.ts'
import { ask } from './support.ts'
import { publishLocation } from './tracking.ts'
import { loadPage } from './web/page.ts'

const allow = (...roles: Role[]) => async (req: FastifyRequest) => { requireRole(req, ...roles) }
const signedIn = async (req: FastifyRequest) => { actorOf(req) }
/** A rider acts only for themselves; an admin may look at anyone. */
const riderSelf = (...others: Role[]) => async (req: FastifyRequest) => {
  const actor = requireRole(req, 'rider', ...others)
  if (actor.role === 'rider' && actor.id !== (req.params as { id: string }).id) throw forbidden('This is another rider')
}
const auth = [{ bearer: [] }]
const errors = { '4xx': S.ErrorBody }

export async function buildApp() {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'warn' },
    trustProxy: (_address: string, hop: number) => hop < 1, // exactly one proxy in front, so clients cannot fake their address
    bodyLimit: 256 * 1024,
  }).withTypeProvider<ZodTypeProvider>()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  // Many clients send a JSON content type even when there is nothing to send, as with accepting an offer.
  const parseJson = app.getDefaultJsonParser('error', 'error')
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) =>
    body === '' ? done(null, undefined) : parseJson(req, body as string, done))

  const fail = (req: FastifyRequest, code: string, message: string, details?: unknown) =>
    ({ error: { code, message, ...(details !== undefined && { details }), request_id: req.id } })

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send(fail(req, err.code, err.message, err.details))
    if (hasZodFastifySchemaValidationErrors(err))
      return reply.code(400).send(fail(req, 'VALIDATION_ERROR', 'The request is not valid', err.validation.map((v) => ({
        in: err.validationContext, field: v.instancePath.replace(/^\//, '').replaceAll('/', '.'), message: v.message,
      }))))
    if (err.statusCode >= 400 && err.statusCode < 500)
      return reply.code(err.statusCode).send(fail(req, err.statusCode === 429 ? 'RATE_LIMITED' : (err.code ?? 'BAD_REQUEST'), err.message))
    if (err.code === '22021' || err.code === '22P05') // Postgres cannot store these characters
      return reply.code(400).send(fail(req, 'INVALID_TEXT', 'The request contains characters that are not allowed'))
    req.log.error(err)
    if (isOutage(err))
      return reply.code(503).header('retry-after', '1').send(fail(req, 'TEMPORARILY_UNAVAILABLE', 'A service we depend on is not reachable. Please try again'))
    return reply.code(500).send(fail(req, 'INTERNAL_ERROR', 'Something went wrong on our side'))
  })
  app.setNotFoundHandler((req, reply) => reply.code(404).send(fail(req, 'ROUTE_NOT_FOUND', `${req.method} ${req.url.split('?')[0]} does not exist`)))

  await app.register(cors, { origin: '*', exposedHeaders: ['idempotency-replayed', 'x-ratelimit-remaining', 'retry-after'] })
  await app.register(jwt, { secret: config.jwtSecret, sign: { algorithm: 'HS256', expiresIn: '12d' }, verify: { algorithms: ['HS256'] } })
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Dispatch API', version: '1.0.0',
        description: 'Orders, rider dispatch, live tracking, payments and support. Get tokens from `/api/eval/actors` or `/api/auth/register`, then press **Authorize**.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: (route) => {
      const out = jsonSchemaTransform(route as Parameters<typeof jsonSchemaTransform>[0])
      return route.url === '/api/payments/webhook' ? { ...out, schema: { ...(out.schema as object), ...S.webhookDocs } } : out
    },
  })
  await app.register(swaggerUi, { routePrefix: '/docs' })

  app.addHook('onRequest', identify)
  // Counted per signed-in actor, so 100 riders behind one address do not share a budget.
  await app.register(rateLimit, {
    global: true, hook: 'preValidation', max: config.rateLimitPerMin, timeWindow: 60_000,
    redis, nameSpace: `${config.prefix}:rl:`, skipOnError: true,
    keyGenerator: (req) => req.user?.sub ?? req.ip,
  })
  app.addHook('preValidation', async (req) => { req.body = S.normalise(req.routeOptions.url ?? '', req.body) })

  let closing = false
  app.addHook('preClose', async () => { closing = true; await demoFinished() })

  const token = (id: string, role: Role) => app.jwt.sign({ sub: id, role })

  await app.register(async (r0) => {
    const r = r0.withTypeProvider<ZodTypeProvider>()

    // ---- service ----
    // The live page shows test traffic, so it exists only where the test hooks are on.
    if (config.evalHooks) {
      for (const [url, file] of await loadPage())
        r.get(url, { schema: { hide: true }, config: { rateLimit: false } }, async (_req, reply) =>
          reply.type(file.type).header('cache-control', file.cache).send(file.body))
      r.get('/api/live', { schema: { tags: ['service'], summary: 'What the live map shows: positions, orders and dispatch decisions with shortened ids' } }, () => live())
      r.post('/api/demo', { schema: { tags: ['service'], summary: 'Start a short run of demo traffic for the live map; one run at a time' }, config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
        async (_req, reply) => reply.code(202).send(await startDemo(app, () => closing)))
    } else r.get('/', { schema: { hide: true }, config: { rateLimit: false } }, async (_req, reply) => reply.redirect('/docs'))
    r.get('/health', { schema: { tags: ['service'], summary: 'Checks Postgres and Redis' }, config: { rateLimit: false } }, async (_req, reply) => {
      const up = (p: Promise<unknown>) => p.then(() => true, () => false)
      const [postgres, cache] = await Promise.all([up(pool.query('SELECT 1')), up(redis.ping())])
      return reply.code(postgres && cache ? 200 : 503).send({ ok: postgres && cache, postgres, redis: cache })
    })
    r.get('/api/stats', { schema: { tags: ['service'], summary: 'Live totals and a recount of the dispatch guarantees' } }, () => stats())

    // ---- auth ----
    const perIp = { rateLimit: { max: config.loginLimitPerMin, timeWindow: 60_000, keyGenerator: (req: FastifyRequest) => `auth:${req.ip}` } }
    r.post('/api/auth/register', { config: perIp, schema: { tags: ['auth'], summary: 'Create a customer, restaurant or rider', body: S.RegisterBody, response: { 201: S.Session, ...errors } } },
      async (req, reply) => {
        const a = await register(req.body)
        return reply.code(201).send({ ...a, token: token(a.id, a.role) })
      })
    r.post('/api/auth/login', { config: perIp, schema: { tags: ['auth'], summary: 'Get a token', body: S.LoginBody, response: { 200: S.Session, ...errors } } },
      async (req) => {
        const a = await login(req.body.email, req.body.password)
        return { ...a, token: token(a.id, a.role) }
      })

    // ---- orders ----
    r.post('/api/orders', {
      onRequest: allow('customer'),
      schema: {
        tags: ['orders'], summary: 'Place an order', security: auth, body: S.OrderBody,
        headers: z.looseObject({ 'idempotency-key': z.string().min(1).max(200).describe('Retry with the same key to get the same order back') }),
        response: { 200: S.Order.describe('Replay of an earlier request'), 201: S.Order, ...errors },
      },
    }, async (req, reply) => {
      const { id, replayed } = await createOrder(actorOf(req), req.headers['idempotency-key'], req.body)
      if (replayed) reply.header('idempotency-replayed', 'true')
      return reply.code(replayed ? 200 : 201).send(await viewOrder(id))
    })
    r.get('/api/orders', {
      onRequest: signedIn,
      schema: { tags: ['orders'], summary: 'Your orders, newest first', security: auth, querystring: z.object({ status: z.enum(STATUSES).optional(), limit: z.coerce.number().int().min(1).max(100).default(20) }) },
    }, async (req) => ({ orders: await listOrders(actorOf(req), req.query.status, req.query.limit) }))
    r.get('/api/orders/:id', {
      onRequest: signedIn,
      schema: { tags: ['orders'], summary: 'One order with rider position and ETA', security: auth, params: S.IdParam, response: { 200: S.Order, ...errors } },
    }, (req) => viewOrder(req.params.id, actorOf(req)))
    r.post('/api/orders/:id/status', {
      onRequest: signedIn,
      schema: {
        tags: ['orders'], summary: 'Move an order to its next status', security: auth, params: S.IdParam, body: S.StatusBody, response: { 200: S.Order, ...errors },
        description: 'Restaurant: ACCEPTED (after payment), READY. Assigned rider: PICKED_UP, DELIVERED. Customer may cancel until the food is READY, the restaurant until it is picked up.',
      },
    }, (req) => changeStatus(actorOf(req), req.params.id, req.body.status, req.body.reason))
    r.get('/api/orders/:id/track', {
      onRequest: signedIn,
      schema: {
        tags: ['tracking'], summary: 'Live updates (Server-Sent Events)', security: auth, params: S.IdParam, querystring: S.TrackQuery,
        description: 'Each `data:` line is JSON: `{type: snapshot|status|location, order_id, status, rider: {id, lat, lng}, eta: {seconds, minutes, arrives_at}, eta_minutes, at}`. Ends after DELIVERED or CANCELLED.',
      },
    }, async (req, reply) => {
      await viewOrder(req.params.id, actorOf(req))
      await streamOrder(req, reply, req.params.id)
    })
    r.get('/api/orders/:id/dispatch', {
      onRequest: signedIn,
      schema: { tags: ['dispatch'], summary: 'Why this rider? Every decision, candidate and offer', security: auth, params: S.IdParam },
    }, async (req) => {
      const o = await viewOrder(req.params.id, requireRole(req, 'restaurant', 'admin', 'customer'))
      const [decisions, offers] = await Promise.all([
        rows('SELECT at, outcome, rider_id, radius_m, surge, candidates FROM dispatch_decisions WHERE order_id=$1 ORDER BY id', [o.id]),
        rows('SELECT id AS offer_id, rider_id, status, distance_m, batched, created_at, expires_at, responded_at FROM offers WHERE order_id=$1 ORDER BY created_at', [o.id]),
      ])
      return { order_id: o.id, status: o.status, assigned_rider: o.rider_id, decisions, offers }
    })

    // ---- restaurants ----
    r.put('/api/restaurants/:id/menu', {
      onRequest: allow('restaurant'),
      schema: { tags: ['restaurants'], summary: 'Replace your menu', security: auth, params: S.IdParam, body: S.MenuBody },
    }, async (req) => {
      if (actorOf(req).id !== req.params.id) throw forbidden('This is another restaurant')
      await one('UPDATE restaurants SET menu=$2 WHERE id=$1', [req.params.id, JSON.stringify(req.body.items)])
      return { items: req.body.items }
    })
    r.get('/api/restaurants', { schema: { tags: ['restaurants'], summary: 'Restaurants and their menus' } },
      async () => ({ restaurants: await rows('SELECT id, name, lat, lng, prep_minutes, menu FROM restaurants WHERE NOT open_menu ORDER BY name LIMIT 100') }))

    // ---- riders ----
    r.post('/api/riders/:id/location', {
      onRequest: riderSelf(),
      schema: { tags: ['riders'], summary: 'Send a location ping (every 5 seconds)', security: auth, params: S.IdParam, body: S.Point, response: { 200: z.object({ ok: z.boolean(), online: z.boolean() }), ...errors } },
    }, async (req) => {
      const p = { lat: req.body.lat, lng: req.body.lng }
      await publishLocation(req.params.id, p, await recordPing(req.params.id, p))
      return { ok: true, online: true }
    })
    r.get('/api/riders/:id', {
      onRequest: riderSelf('admin'),
      schema: { tags: ['riders'], summary: 'Load, position and whether the rider is online', security: auth, params: S.IdParam },
    }, async (req) => {
      const d = await one('SELECT id, name, capacity, load FROM riders WHERE id=$1', [req.params.id])
      if (!d) throw notFound('Rider')
      const position = await positionOf(d.id)
      return { ...d, online: position?.online ?? false, position }
    })
    r.get('/api/riders/:id/offers', {
      onRequest: riderSelf('admin'),
      schema: { tags: ['dispatch'], summary: 'Offers waiting for this rider', security: auth, params: S.IdParam, response: { 200: S.Offers, ...errors } },
    }, async (req) => ({
      offers: (await liveOffers(req.params.id)).map((f) => ({
        offer_id: f.offer_id, order_id: f.order_id, distance_m: f.distance_m, batched: f.batched,
        expires_at: f.expires_at.toISOString(), restaurant: { name: f.restaurant_name, lat: f.lat, lng: f.lng },
        drop: { lat: f.drop_lat, lng: f.drop_lng },
      })),
    }))
    const offerRoute = (summary: string) =>
      ({ tags: ['dispatch'], summary, security: auth, params: S.OfferParams, response: { 200: S.OfferResult, ...errors } })
    r.post('/api/riders/:id/offers/:offerId/accept', { onRequest: riderSelf(), schema: offerRoute('Accept within 30 seconds; later returns 409 OFFER_EXPIRED') },
      (req) => acceptOffer(actorOf(req), req.params.id, req.params.offerId))
    r.post('/api/riders/:id/offers/:offerId/decline', { onRequest: riderSelf(), schema: offerRoute('Pass the order to the next rider now') },
      (req) => declineOffer(actorOf(req), req.params.id, req.params.offerId))

    // ---- support and ops ----
    r.post('/api/support/ask', {
      onRequest: signedIn,
      config: { rateLimit: { max: config.supportLimitPerMin, timeWindow: 60_000 } },
      schema: { tags: ['support'], summary: 'Ask about an order; without order_id your latest order is used', security: auth, body: S.AskBody },
    }, (req) => ask(actorOf(req), req.body.question, req.body.order_id))
    r.get('/api/ops/delays', {
      onRequest: allow('admin'),
      schema: { tags: ['ops'], summary: 'Late orders grouped by cause', security: auth, querystring: z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) }) },
    }, (req) => delayReport(req.query.hours))
    r.get('/api/ops/orders/:id/delay', {
      onRequest: allow('admin', 'restaurant'),
      schema: { tags: ['ops'], summary: 'Delay classification of one order', security: auth, params: S.IdParam },
    }, async (req) => {
      const { order, delay } = await analyseDelay(req.params.id, actorOf(req))
      return { order_id: order.id, status: order.status, ...delay }
    })
    r.get('/api/ops/invariants', { schema: { tags: ['ops'], summary: 'Recount: two riders on one order, riders over capacity' } }, () => invariants())

    // ---- eval hooks ----
    if (config.evalHooks)
      r.post('/api/eval/actors', { schema: { tags: ['eval'], summary: 'Create test riders, restaurants and customers with tokens', body: S.EvalBody } },
        (req) => createEvalActors(req.body, token))
  })

  // Separate scope: the signature covers the raw bytes, so nothing may parse the body first.
  await app.register(async (hook) => {
    hook.removeAllContentTypeParsers()
    hook.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
    hook.post('/api/payments/webhook', {
      config: { rateLimit: { max: 6000, timeWindow: 60_000 } },
      schema: {
        tags: ['payments'], summary: 'Signed payment events from the provider',
        description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Body `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`. Signatures older than 5 minutes are rejected; a repeated event id changes nothing.',
      },
    }, async (req) => handleWebhook(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), req.headers['x-signature']))
  })

  return app
}
