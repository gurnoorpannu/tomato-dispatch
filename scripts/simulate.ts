/**
 * Load simulator. Talks only to the public API, like a real client, and checks the
 * results from the outside.
 *
 * Several URLs, separated by commas, spread the calls over several instances.
 *
 *   node scripts/simulate.ts --orders 200 --riders 100 --seconds 60 --url http://localhost:3000
 */
import { createHmac, randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'

const { values: v } = parseArgs({ options: {
  url: { type: 'string', default: process.env.BASE_URL ?? 'http://localhost:3000' },
  orders: { type: 'string', default: '200' }, riders: { type: 'string', default: '100' },
  seconds: { type: 'string', default: '60' }, capacity: { type: 'string', default: '2' },
  ignore: { type: 'string', default: '0.05' }, watch: { type: 'string', default: '20' },
  trip: { type: 'string', default: '4' }, grace: { type: 'string', default: '60' },
} })
const ORDERS = +v.orders, RIDERS = +v.riders, SECONDS = +v.seconds, CAPACITY = +v.capacity, TRIP_MS = +v.trip * 1000
const servers = v.url.split(',')
const server = () => servers[Math.floor(Math.random() * servers.length)]
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test'
// A fresh spot on the map per run, so leftovers of an earlier run cannot interfere.
const near = { lat: 12.9 + Math.random() * 4, lng: 76 + Math.random() * 3 }

type Who = { id: string; token: string }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const latency: Record<string, number[]> = {}
const problems: string[] = []
const failures: Record<string, number> = {}

async function callOnce(name: string, method: string, path: string, who?: Who | null, body?: unknown, headers: Record<string, string> = {}) {
  const began = performance.now()
  try {
    const res = await fetch(server() + path, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(who && { authorization: `Bearer ${who.token}` }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    const json: any = await res.json()
    ;(latency[name] ??= []).push(performance.now() - began)
    if (!res.ok) { const k = `${name} ${res.status} ${json?.error?.code}`; failures[k] = (failures[k] ?? 0) + 1 }
    return { ok: res.ok, status: res.status, body: json }
  } catch (err) {
    const k = `${name} ${(err as Error).name}`; failures[k] = (failures[k] ?? 0) + 1
    return { ok: false, status: 0, body: null as any }
  }
}
/** Like a phone with a bad connection: when the server is unreachable, send the same thing again. */
async function call(...args: Parameters<typeof callOnce>) {
  let res = await callOnce(...args)
  for (let i = 0; i < 40 && res.status === 0 && args[0] !== 'poll offers' && args[0] !== 'ping'; i++) {
    await sleep(500)
    res = await callOnce(...args)
    // The first try may have been saved just before the connection broke.
    const wanted = (args[4] as any)?.status
    if (res.status === 409 && wanted && res.body?.error?.details?.from === wanted) return { ...res, ok: true }
  }
  return res
}
const pct = (list: number[], p: number) => (list.length ? [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] : NaN)

const made = await call('actors', 'POST', '/api/eval/actors', null, { riders: RIDERS, restaurants: 10, customers: 50, near, rider_capacity: CAPACITY })
if (!made.ok) { console.error('Could not create actors. Is EVAL_HOOKS=true?', made.body); process.exit(1) }
const { riders, restaurants, customers } = made.body as Record<string, Who[]>

const readyAt = new Map<string, number>()
const offeredAt = new Map<string, number>()
const winners = new Map<string, string>()
const delivered = new Set<string>()
const ignored = new Set<string>()
const seen = { location: 0, status: 0, badEta: 0 }
let running = true

async function placeOrder(i: number) {
  const customer = customers[i % customers.length], shop = restaurants[i % restaurants.length]
  const key = randomUUID()
  const body = { restaurant_id: shop.id, items: [{ name: 'Thali', quantity: 1 + (i % 3), price: 150 }], delivery: { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 } }
  const send = () => call('create order', 'POST', '/api/orders', customer, body, { 'idempotency-key': key })
  // Every tenth client double-taps.
  const [first, second] = await Promise.all(i % 10 === 0 ? [send(), send()] : [send()])
  if (!first.ok) return
  if (second?.ok && second.body.id !== first.body.id) problems.push(`duplicate order for key ${key}`)
  const { id, total } = first.body
  if (i < +v.watch) void follow(customer, id)
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: total } })
  const t = Math.floor(Date.now() / 1000)
  const sig = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`
  await call('webhook', 'POST', '/api/payments/webhook', null, raw, { 'x-signature': sig })
  await call('status', 'POST', `/api/orders/${id}/status`, shop, { status: 'ACCEPTED' })
  const ready = await call('status', 'POST', `/api/orders/${id}/status`, shop, { status: 'READY' })
  if (ready.ok) readyAt.set(id, Date.now())
}

async function follow(customer: Who, id: string) {
  try {
    const res = await fetch(`${server()}/api/orders/${id}/track`, { headers: { authorization: `Bearer ${customer.token}` } })
    let text = ''
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      const parts = (text + chunk).split('\n\n')
      text = parts.pop()!
      for (const p of parts.filter((x) => x.startsWith('data: '))) {
        const e = JSON.parse(p.slice(6))
        if (e.type === 'location') seen.location++; else seen.status++
        if (e.eta && (e.eta.seconds < 0 || e.eta.minutes > 120)) seen.badEta++
      }
    }
  } catch { /* closed at the end of the run */ }
}

async function ride(rider: Who) {
  const at = { lat: near.lat + (Math.random() - 0.5) * 0.03, lng: near.lng + (Math.random() - 0.5) * 0.03 }
  const inHand = new Set<string>()
  const ping = async () => {
    await sleep(Math.random() * 5000)
    while (running) {
      at.lat += (Math.random() - 0.5) * 0.001; at.lng += (Math.random() - 0.5) * 0.001
      await call('ping', 'POST', `/api/riders/${rider.id}/location`, rider, at)
      await sleep(5000)
    }
  }
  const carry = async (orderId: string) => {
    await sleep(TRIP_MS * (0.5 + Math.random()))
    await call('status', 'POST', `/api/orders/${orderId}/status`, rider, { status: 'PICKED_UP' })
    await sleep(TRIP_MS * (0.5 + Math.random()))
    inHand.delete(orderId) // before the request: the server frees the slot when it commits
    if ((await call('status', 'POST', `/api/orders/${orderId}/status`, rider, { status: 'DELIVERED' })).ok) delivered.add(orderId)
  }
  const work = async () => {
    const skip = new Set<string>()
    while (running) {
      const res = await call('poll offers', 'GET', `/api/riders/${rider.id}/offers`, rider)
      for (const f of res.ok ? res.body.offers : []) {
        if (!offeredAt.has(f.order_id)) offeredAt.set(f.order_id, Date.now())
        if (skip.has(f.offer_id)) continue
        if (!ignored.has(f.order_id) && Math.random() < +v.ignore) { // this rider's phone is in a pocket
          ignored.add(f.order_id)
          skip.add(f.offer_id)
          continue
        }
        const url = `/api/riders/${rider.id}/offers/${f.offer_id}/accept`
        const [a, b] = await Promise.all([call('accept', 'POST', url, rider), call('accept', 'POST', url, rider)])
        if (!a.ok && !b.ok) continue
        const other = winners.get(f.order_id)
        if (other && other !== rider.id) problems.push(`order ${f.order_id} went to two riders`)
        winners.set(f.order_id, rider.id)
        inHand.add(f.order_id)
        if (inHand.size > CAPACITY) problems.push(`rider ${rider.id} holds ${inHand.size} orders`)
        void carry(f.order_id)
      }
      await sleep(700 + Math.random() * 600)
    }
  }
  await Promise.all([ping(), work()])
}

console.log(`${ORDERS} orders over ${SECONDS}s, ${RIDERS} riders with capacity ${CAPACITY}, ${v.url}`)
const began = Date.now()
const riding = riders.map(ride)
const placing = Array.from({ length: ORDERS }, async (_, i) => { await sleep((i / ORDERS) * SECONDS * 1000); await placeOrder(i) })
const progress = setInterval(() => console.log(`  ${Math.round((Date.now() - began) / 1000)}s: ${readyAt.size} ready, ${winners.size} assigned, ${delivered.size} delivered`), 10_000)
await Promise.all(placing)
const deadline = Date.now() + +v.grace * 1000
while (delivered.size < ORDERS && Date.now() < deadline) await sleep(250)
running = false
clearInterval(progress)
await Promise.all(riding)

const check = await call('invariants', 'GET', '/api/ops/invariants')
const waits = [...offeredAt].filter(([id]) => readyAt.has(id)).map(([id, t]) => Math.max(0, t - readyAt.get(id)!) / 1000)
console.log(`\nDelivered ${delivered.size}/${ORDERS} in ${Math.round((Date.now() - began) / 1000)}s`)
console.log(`READY to offer seen by a rider: p50 ${pct(waits, 0.5).toFixed(2)}s, p95 ${pct(waits, 0.95).toFixed(2)}s, max ${Math.max(...waits).toFixed(2)}s (riders poll about once a second)`)
console.log(`Tracking events: ${seen.location} location, ${seen.status} status, ${seen.badEta} implausible ETAs`)
console.table(Object.fromEntries(Object.entries(latency).map(([k, l]) => [k, { calls: l.length, p50_ms: Math.round(pct(l, 0.5)), p95_ms: Math.round(pct(l, 0.95)), max_ms: Math.round(Math.max(...l)) }])))
console.log('Failed calls:', Object.keys(failures).length ? failures : 'none')
console.log('Server recount:', check.body)
if (delivered.size < ORDERS) problems.push(`${ORDERS - delivered.size} orders were not delivered`)
if (!check.body?.ok) problems.push('server invariants do not hold')
console.log(problems.length ? `FAILED\n- ${problems.slice(0, 20).join('\n- ')}` : 'PASSED: no double assignment, no rider over capacity')
process.exit(problems.length ? 1 : 0)
