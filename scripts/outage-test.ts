/**
 * Redis goes away in the middle of an order and comes back. Orders must keep answering from
 * Postgres, and an order that became READY meanwhile must still find a rider afterwards.
 * Starts its own Redis, database and server, so nothing else is touched.
 *
 *   node scripts/outage-test.ts
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHmac } from 'node:crypto'
import pg from 'pg'

const [port, redisPort, name] = [3096, 6391, `tomato_outage_${process.pid}`]
const adminUrl = process.env.ADMIN_DATABASE_URL ?? 'postgres://localhost:5432/postgres'
const dbUrl = Object.assign(new URL(adminUrl), { pathname: `/${name}` }).toString()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const exited = (p: ChildProcess) => new Promise<number | null>((done) => p.exitCode !== null ? done(p.exitCode) : p.once('exit', done))
const sql = async (text: string) => {
  const c = new pg.Client(adminUrl)
  await c.connect(); await c.query(text); await c.end()
}
const startRedis = () => spawn('redis-server', ['--port', `${redisPort}`, '--bind', '127.0.0.1', '--save', '', '--logfile', '/dev/null'])

const base = `http://127.0.0.1:${port}`
async function call(method: string, path: string, token?: string, body?: object | string, headers = {}) {
  const began = Date.now()
  const res = await fetch(base + path, {
    method, signal: AbortSignal.timeout(8000),
    headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  }).catch((err) => ({ status: 0, json: async () => ({ status: err.name }) }))
  return { status: res.status, ms: Date.now() - began, body: (await res.json()) as any }
}
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await fn()
    if (v) return v
  }
  throw new Error(`${what}: did not happen within ${ms} ms`)
}
let failed = 0
function check(what: string, got: { status: number; ms: number; body: any }, status: number) {
  const ok = got.status === status && got.ms < 2000
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}: ${got.status} in ${got.ms} ms`, ok ? '' : got.body)
}

await sql(`CREATE DATABASE ${name}`)
let cache = startRedis()
const server = spawn('node', ['src/main.ts'], {
  stdio: ['ignore', 'ignore', process.env.DEBUG ? 'inherit' : 'ignore'],
  env: { ...process.env, PORT: `${port}`, DATABASE_URL: dbUrl, REDIS_URL: `redis://127.0.0.1:${redisPort}`, EVAL_HOOKS: 'true' },
})
try {
  await until('server start', async () => (await call('GET', '/health')).status === 200)
  const { customers: [c], restaurants: [r], riders: [d] } =
    (await call('POST', '/api/eval/actors', undefined, { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9, lng: 77.5 } })).body
  let n = 0
  const order = () => call('POST', '/api/orders', c.token, { restaurant_id: r.id, items: [{ name: 'Idli', price: 50 }] }, { 'idempotency-key': `k${++n}` })
  const status = (id: string, who: { token: string }, to: string) => call('POST', `/api/orders/${id}/status`, who.token, { status: to })
  const pay = (o: any) => {
    const raw = JSON.stringify({ id: `evt_${o.id}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } })
    const t = Math.floor(Date.now() / 1000)
    const v1 = createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test').update(`${t}.${raw}`).digest('hex')
    return call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${v1}` })
  }
  const offer = (id: string) => until('offer', async () =>
    (await call('GET', `/api/riders/${d.id}/offers`, d.token)).body.offers?.find((f: any) => f.order_id === id))
  const accept = (f: any) => call('POST', `/api/riders/${d.id}/offers/${f.offer_id}/accept`, d.token)

  const first = (await order()).body
  await pay(first); await status(first.id, r, 'ACCEPTED'); await status(first.id, r, 'READY')
  await accept(await offer(first.id))

  console.log('--- Redis stops')
  cache.kill('SIGKILL'); await exited(cache); await sleep(300)
  check('read an order with a rider', await call('GET', `/api/orders/${first.id}`, c.token), 200)
  check('rider picks up', await status(first.id, d, 'PICKED_UP'), 200)
  const placed = await order()
  check('place an order', placed, 201)
  check('pay for it', await pay(placed.body), 200)
  check('restaurant accepts', await status(placed.body.id, r, 'ACCEPTED'), 200)
  check('restaurant marks it ready', await status(placed.body.id, r, 'READY'), 200)
  check('location ping asks to retry', await call('POST', `/api/riders/${d.id}/location`, d.token, { lat: 12.9, lng: 77.5 }), 503)
  check('health reports it', await call('GET', '/health'), 503)

  console.log('--- Redis is back, empty')
  cache = startRedis()
  await until('ping', async () => (await call('POST', `/api/riders/${d.id}/location`, d.token, { lat: 12.9, lng: 77.5 })).status === 200)
  const f = await offer(placed.body.id)
  check('the waiting order is offered and accepted', await accept(f), 200)
  check('and delivered', (await status(placed.body.id, d, 'PICKED_UP'), await status(placed.body.id, d, 'DELIVERED')), 200)

  console.log('--- shutdown while Redis is down')
  cache.kill('SIGKILL'); await exited(cache); await sleep(300)
  server.kill('SIGTERM')
  const code = await exited(server)
  if (code !== 0) failed++
  console.log(`${code === 0 ? 'ok  ' : 'FAIL'} exit code ${code}`)
} finally {
  server.kill('SIGKILL'); cache.kill('SIGKILL')
  await exited(server)
  await sql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
}
console.log(failed ? `FAILED: ${failed}` : 'PASSED')
process.exit(failed ? 1 : 0)
