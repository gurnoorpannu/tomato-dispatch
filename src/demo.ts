import type { InjectOptions } from 'fastify'
import { randomUUID } from 'node:crypto'
import { rows } from './db.ts'
import { jitter, type Point } from './geo.ts'
import { changeStatus } from './orders.ts'
import { sign } from './payments.ts'
import { keys, redis } from './redis.ts'
import { DEMO_CENTRE, drive, lengthM, roads } from './roads.ts'

/*
 * One-click traffic for the live page. It goes through the public API with ordinary
 * tokens and signed webhooks, so what the map shows is the real dispatcher at work.
 */

const KITCHENS = 6, RIDERS_EACH = 5, ORDERS = 40, SPREAD_SEC = 30, MAX_SEC = 150
const TICK_MS = 1000
const STEP_M = 125 // per tick: about 20 times real speed, so a trip fits in a demo

type Api = { inject(o: InjectOptions): PromiseLike<{ statusCode: number; body: string }> }
type Who = { id: string; token: string }
type Task = { id: string; picked: boolean; pickup: Point; drop: Point }

export const demoState = async () => ({ running: (await redis.exists(keys.demo)) === 1 })

/** The way each demo rider is driving, for the map. In Redis because another instance may serve the page. */
export async function demoWays() {
  const all = await redis.hgetall(keys.demoWays)
  return new Map(Object.entries(all).map(([rider, way]) => [rider, JSON.parse(way) as [number, number][]]))
}
async function showWay(rider: string, way: Point[] | null) {
  if (!way) return void await redis.hdel(keys.demoWays, rider)
  await redis.hset(keys.demoWays, rider, JSON.stringify(way.map((p) => [+p.lat.toFixed(5), +p.lng.toFixed(5)])))
  await redis.expire(keys.demoWays, MAX_SEC)
}

const LOCK_SEC = 8
let running: Promise<unknown> = Promise.resolve()
/** Shutdown waits for this, so the demo never talks to a closed database. */
export const demoFinished = () => running

/**
 * The lock lives in Redis, so several instances still run one demo at a time. It is short
 * and renewed while the demo runs: after a crash or deploy the button works again in seconds.
 */
export async function startDemo(api: Api, stopped: () => boolean) {
  const started = (await redis.set(keys.demo, '1', 'EX', LOCK_SEC, 'NX')) !== null
  if (started) {
    const renew = setInterval(() => redis.expire(keys.demo, LOCK_SEC).catch(() => {}), 2000)
    running = run(api, stopped)
      .catch((err) => console.error('demo stopped:', err.message))
      .finally(() => { clearInterval(renew); return redis.del(keys.demo) })
      .catch(() => {}) // Redis is already closed during shutdown; the lock runs out by itself
  }
  return { started, running: true }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function run(api: Api, stopped: () => boolean) {
  const post = async (url: string, who: Who | null, payload: unknown, headers: Record<string, string> = {}) => {
    const res = await api.inject({
      method: 'POST', url, payload: payload as any,
      headers: { 'content-type': 'application/json', ...(who && { authorization: `Bearer ${who.token}` }), ...headers },
    })
    return { ok: res.statusCode < 300, body: JSON.parse(res.body) }
  }
  // An interrupted demo leaves orders behind, and the new riders would be offered those.
  const leftovers = await rows(
    `SELECT o.id FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
      WHERE o.status IN ('PLACED','ACCEPTED','READY') AND r.open_menu
        AND r.lat BETWEEN $1-0.05 AND $1+0.05 AND r.lng BETWEEN $2-0.05 AND $2+0.05`, [DEMO_CENTRE.lat, DEMO_CENTRE.lng])
  for (const o of leftovers) await changeStatus({ id: 'demo', role: 'admin' }, o.id, 'CANCELLED', 'Left over from an earlier demo')

  const streets = await roads()
  await redis.del(keys.demoWays)
  /** A place on a street near a restaurant. Not up Chamundi Hill, where 1.5 km can be 6 km by road. */
  const spot = (zone: Point, minM: number, maxM: number): Point => {
    const place = streets.nearest(jitter(zone, minM, maxM))
    return lengthM(streets.route(zone, place)) < 3000 ? place : spot(zone, minM, maxM)
  }
  const until = Date.now() + MAX_SEC * 1000
  const orders = new Map<string, Task>()
  let delivered = 0
  let ignoredOne = false
  const over = () => stopped() || delivered >= ORDERS || Date.now() > until

  const zones = await Promise.all(Array.from({ length: KITCHENS }, async (_, i) => {
    const angle = (i / KITCHENS) * 2 * Math.PI
    const near = streets.nearest({ lat: DEMO_CENTRE.lat + Math.sin(angle) * 0.013, lng: DEMO_CENTRE.lng + Math.cos(angle) * 0.016 })
    const { body } = await post('/api/eval/actors', null, { riders: RIDERS_EACH, restaurants: 1, customers: 2, near, rider_capacity: 2 })
    return { near, ...(body as { riders: Who[]; restaurants: Who[]; customers: Who[] }) }
  }))

  const order = async (i: number) => {
    const zone = zones[i % KITCHENS]
    const [shop, customer] = [zone.restaurants[0], zone.customers[i % 2]]
    const drop = spot(zone.near, 500, 1700)
    const made = await post('/api/orders', customer, { restaurant_id: shop.id, items: [{ name: 'Thali', quantity: 1, price: 180 }], delivery: drop }, { 'idempotency-key': randomUUID() })
    if (!made.ok) return
    const { id, total } = made.body
    orders.set(id, { id, picked: false, pickup: zone.near, drop })
    const raw = JSON.stringify({ id: `evt_demo_${id}`, type: 'payment.succeeded', data: { order_id: id, amount: total } })
    const t = Math.floor(Date.now() / 1000)
    await post('/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${sign(raw, t)}` })
    await post(`/api/orders/${id}/status`, shop, { status: 'ACCEPTED' })
    await sleep(1500)
    await post(`/api/orders/${id}/status`, shop, { status: 'READY' })
  }

  const ride = async (rider: Who, zone: Point) => {
    let at = spot(zone, 200, 1500)
    let way: Point[] = [] // corners still ahead
    let goal: Point | null = null
    const tasks: Task[] = []
    const ignored = new Set<string>()
    await sleep(Math.random() * TICK_MS)
    while (!over()) {
      const next = tasks.find((x) => !x.picked) ?? tasks[0]
      const target = next && (next.picked ? next.drop : next.pickup)
      if (target) {
        if (goal !== target) { // a new stop: carry on to the next corner and find the way from there
          goal = target
          way = streets.route(way[0] ?? at, target)
          await showWay(rider.id, [at, ...way])
        }
        at = drive(at, way, STEP_M)
        await post(`/api/riders/${rider.id}/location`, rider, at)
        const arrived = way.length === 0
        if (arrived && !next.picked) {
          next.picked = (await post(`/api/orders/${next.id}/status`, rider, { status: 'PICKED_UP' })).ok
        } else if (arrived) {
          if ((await post(`/api/orders/${next.id}/status`, rider, { status: 'DELIVERED' })).ok) delivered++
          tasks.splice(tasks.indexOf(next), 1)
        }
      } else {
        if (goal) { goal = null; await showWay(rider.id, null) }
        await post(`/api/riders/${rider.id}/location`, rider, at)
      }
      const res = await api.inject({ method: 'GET', url: `/api/riders/${rider.id}/offers`, headers: { authorization: `Bearer ${rider.token}` } })
      for (const f of res.statusCode === 200 ? JSON.parse(res.body).offers as { offer_id: string; order_id: string }[] : []) {
        const task = orders.get(f.order_id)
        if (!task || ignored.has(f.offer_id)) continue
        if (!ignoredOne && orders.size > 4) { // one rider per run does not answer, to show a timeout
          ignoredOne = true
          ignored.add(f.offer_id)
          continue
        }
        const answer = Math.random() < 0.1 ? 'decline' : 'accept'
        const { ok } = await post(`/api/riders/${rider.id}/offers/${f.offer_id}/${answer}`, rider, {})
        if (ok && answer === 'accept') tasks.push(task)
      }
      await sleep(TICK_MS)
    }
  }
  await Promise.all([
    ...zones.flatMap((z) => z.riders.map((r) => ride(r, z.near))),
    (async () => {
      const placed: Promise<void>[] = []
      for (let i = 0; i < ORDERS && !over(); i++) {
        await sleep((SPREAD_SEC / ORDERS) * 1000)
        placed.push(order(i))
      }
      await Promise.all(placed)
    })(),
  ])
}
