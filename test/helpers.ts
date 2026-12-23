import { afterAll, beforeAll, expect } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { ensureAdmin } from '../src/auth.ts'
import { migrate, pool } from '../src/db.ts'
import { startWorker } from '../src/dispatch.ts'
import { sign } from '../src/payments.ts'
import { dispatchQueue } from '../src/queue.ts'
import { redis, subscriber } from '../src/redis.ts'
import { closeStreams } from '../src/sse.ts'

export const HUB = { lat: 12.9716, lng: 77.5946 }
export let app: FastifyInstance
let stopWorker: (() => Promise<void>) | null = null

export function useApp({ worker = true } = {}) {
  beforeAll(async () => {
    await migrate()
    await ensureAdmin()
    app = (await buildApp()) as unknown as FastifyInstance
    await app.ready()
    if (worker) stopWorker = startWorker()
  })
  afterAll(async () => {
    closeStreams()
    await app.close()
    await stopWorker?.()
    await dispatchQueue.close()
    await Promise.allSettled([redis.quit(), subscriber.quit(), pool.end()])
  })
}

export type Who = { id: string; token: string }
export async function call(method: 'GET' | 'POST' | 'PUT', url: string, who?: Who | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method, url, headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...headers },
    ...(body !== undefined && { payload: body as any }),
  })
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, headers: res.headers }
}

export async function actors(n: Partial<{ riders: number; restaurants: number; customers: number; rider_capacity: number; near: typeof HUB }> = {}) {
  const res = await call('POST', '/api/eval/actors', null, { riders: 0, restaurants: 1, customers: 1, near: HUB, ...n })
  expect(res.status).toBe(200)
  return res.body as { riders: (Who & { capacity: number })[]; restaurants: Who[]; customers: Who[] }
}

let seq = 0
export const uniq = (p: string) => `${p}-${process.pid}-${++seq}`
export const place = (customer: Who, restaurant: Who, key = uniq('key'), extra: object = {}) =>
  call('POST', '/api/orders', customer, {
    restaurant_id: restaurant.id, items: [{ name: 'Masala dosa', quantity: 2, price: 125 }],
    delivery: { lat: HUB.lat + 0.01, lng: HUB.lng + 0.01 }, ...extra,
  }, { 'idempotency-key': key })

export function webhook(event: object, o: { t?: number; signature?: string; secret?: string } = {}) {
  const raw = JSON.stringify(event)
  const t = o.t ?? Math.floor(Date.now() / 1000)
  return call('POST', '/api/payments/webhook', null, raw, {
    'content-type': 'application/json', 'x-signature': o.signature ?? `t=${t},v1=${sign(raw, t, o.secret)}`,
  })
}
export const payFor = (o: { id: string; total: number }, id = uniq('evt')) =>
  webhook({ id, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } })
export const setStatus = (who: Who, id: string, status: string) => call('POST', `/api/orders/${id}/status`, who, { status })
export const ping = (r: Who, lat: number, lng: number) => call('POST', `/api/riders/${r.id}/location`, r, { lat, lng })
export const offersOf = async (r: Who) =>
  (await call('GET', `/api/riders/${r.id}/offers`, r)).body.offers as { offer_id: string; order_id: string }[]
export const accept = (r: Who, offerId: string) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r)

export async function readyOrder(customer: Who, restaurant: Who, drop = { lat: HUB.lat + 0.01, lng: HUB.lng + 0.01 }) {
  const o = (await place(customer, restaurant, undefined, { delivery: drop })).body
  expect((await payFor(o)).status).toBe(200)
  expect((await setStatus(restaurant, o.id, 'ACCEPTED')).status).toBe(200)
  expect((await setStatus(restaurant, o.id, 'READY')).status).toBe(200)
  return o as { id: string; total: number }
}
export async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms`)
    await new Promise((r) => setTimeout(r, 40))
  }
}
export const offerFor = (r: Who, orderId: string, ms?: number) =>
  until(async () => (await offersOf(r)).find((o) => o.order_id === orderId), ms)
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export async function expectSound() {
  expect((await call('GET', '/api/ops/invariants')).body).toMatchObject({ ok: true })
}
