import { createHash } from 'node:crypto'
import type { Actor, Role } from './auth.ts'
import { newId } from './auth.ts'
import { one, rows, tx, type Db } from './db.ts'
import { AppError, badRequest, conflict, forbidden, notFound } from './errors.ts'
import { distanceM, routeEtas, unassignedEtaSec, type Point } from './geo.ts'
import { activeOrders, positionOf, refreshActive } from './locations.ts'
import { enqueueDispatch } from './queue.ts'
import { publishOrder } from './tracking.ts'

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const
export type Status = (typeof STATUSES)[number]

/** The whole state machine: from -> to -> who may do it. Anything absent is illegal. */
const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
}
const STAMP: Partial<Record<Status, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
}
const mayEverSet = (role: Role, to: Status) => Object.values(TRANSITIONS).some((t) => t[to]?.includes(role))

export const logEvent = (db: Db, orderId: string, type: string, actor: Actor | null, data: object = {}) =>
  db.query('INSERT INTO order_events (order_id, type, actor_id, actor_role, data) VALUES ($1,$2,$3,$4,$5)',
    [orderId, type, actor?.id ?? null, actor?.role ?? 'system', JSON.stringify(data)])

export function assertCanSee(actor: Actor, o: { customer_id: string; restaurant_id: string; rider_id: string | null }) {
  if (actor.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(actor.id)) return
  throw forbidden('This order belongs to someone else')
}

export type NewOrder = {
  restaurant_id: string
  items: { menu_item_id?: string; name?: string; quantity: number; price?: number }[]
  delivery?: { lat?: number; lng?: number; address?: string }
}

/** Key order must not matter when comparing a retried body with the original. */
const canonical = (v: any): any =>
  Array.isArray(v) ? v.map(canonical)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]))
  : v

export async function createOrder(actor: Actor, key: string, body: NewOrder) {
  const hash = createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex')
  const replay = (o: { id: string; request_hash: string }) => {
    if (o.request_hash !== hash)
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different body')
    return { id: o.id, replayed: true }
  }
  const lookup = () => one('SELECT id, request_hash FROM orders WHERE customer_id=$1 AND idempotency_key=$2', [actor.id, key])

  const earlier = await lookup()
  if (earlier) return replay(earlier)

  const restaurant = await one('SELECT * FROM restaurants WHERE id=$1', [body.restaurant_id])
  if (!restaurant) throw notFound('Restaurant')

  const items = body.items.map((item, i) => {
    const listed = restaurant.menu.find((m: any) => m.id === item.menu_item_id || (item.name && m.name === item.name))
    // The menu price always wins. Client prices count only where the restaurant has an open menu.
    const price = listed?.price ?? (restaurant.open_menu ? (item.price ?? OPEN_MENU_PRICE) : undefined)
    if (price === undefined) throw badRequest('UNKNOWN_ITEM', `items[${i}] is not on this restaurant's menu`)
    return { menu_item_id: listed?.id ?? item.menu_item_id, name: listed?.name ?? item.name ?? item.menu_item_id ?? `Item ${i + 1}`, quantity: item.quantity, price }
  })
  const total = Math.round(items.reduce((sum, i) => sum + i.price * i.quantity, 0) * 100) / 100
  if (total <= 0) throw badRequest('INVALID_TOTAL', 'Order total must be more than zero')

  let drop = body.delivery as Point | undefined
  if (drop?.lat === undefined || drop?.lng === undefined) {
    const home = await one('SELECT lat, lng FROM users WHERE id=$1', [actor.id])
    if (home?.lat == null) throw badRequest('DELIVERY_REQUIRED', 'Send delivery.lat and delivery.lng, or save a home address')
    drop = home as Point
  }
  if (distanceM(restaurant, drop) > 50_000)
    throw badRequest('TOO_FAR', 'The delivery address is more than 50 km from the restaurant')

  const etaSec = unassignedEtaSec(restaurant.prep_minutes * 60, restaurant, drop)
  const id = newId('ord')
  const made = await tx(async (db) => {
    // The unique key settles simultaneous retries: the loser waits, inserts nothing and reads the winner.
    const row = await one(
      `INSERT INTO orders (id, customer_id, restaurant_id, items, total, drop_lat, drop_lng, drop_address,
                           prep_minutes, idempotency_key, request_hash, promised_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(secs => $12))
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING id`,
      [id, actor.id, restaurant.id, JSON.stringify(items), total, drop.lat, drop.lng, body.delivery?.address ?? null,
        restaurant.prep_minutes, key, hash, etaSec + 300], db)
    if (row) await logEvent(db, id, 'PLACED', actor, { total })
    return row
  })
  return made ? { id, replayed: false } : replay((await lookup())!)
}
/** Used when an open-menu restaurant receives an item without any price. */
const OPEN_MENU_PRICE = 100

export async function changeStatus(actor: Actor, orderId: string, to: Status, reason?: string) {
  const riderId = await tx(async (db) => {
    const o = await one('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId], db)
    if (!o) throw notFound('Order')
    assertCanSee(actor, o)
    if (!mayEverSet(actor.role, to)) throw forbidden(`A ${actor.role} cannot set status ${to}`)

    const from = o.status as Status
    const allowed = TRANSITIONS[from][to]
    if (!allowed)
      throw conflict('ILLEGAL_TRANSITION', `Cannot go from ${from} to ${to}`,
        { from, to, allowed: Object.keys(TRANSITIONS[from]) })
    if (!allowed.includes(actor.role)) throw forbidden(`A ${actor.role} cannot move an order from ${from} to ${to}`)
    if (to === 'ACCEPTED' && o.payment_status !== 'PAID')
      throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds')
    if (to === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER', 'No rider has accepted this order yet')

    await db.query(
      `UPDATE orders SET status=$2, ${STAMP[to]}=clock_timestamp(),
              cancel_reason = CASE WHEN $2='CANCELLED' THEN $3 ELSE cancel_reason END,
              payment_status = CASE WHEN $2='CANCELLED' AND payment_status='PAID' THEN 'REFUND_PENDING' ELSE payment_status END
        WHERE id=$1`, [orderId, to, reason ?? null])
    await logEvent(db, orderId, to, actor, { from, ...(reason && { reason }) })

    if (to === 'CANCELLED') {
      const offer = await one(
        `UPDATE offers SET status='CANCELLED', responded_at=clock_timestamp()
          WHERE order_id=$1 AND status='PENDING' RETURNING rider_id`, [orderId], db)
      if (offer) await releaseSlot(db, offer.rider_id)
    }
    if (o.rider_id && (to === 'DELIVERED' || to === 'CANCELLED')) await releaseSlot(db, o.rider_id)
    return o.rider_id as string | null
  })

  if (to === 'READY') await enqueueDispatch(orderId)
  await announce(orderId, riderId)
  return viewOrder(orderId)
}

export const releaseSlot = (db: Db, riderId: string) =>
  db.query('UPDATE riders SET load = load - 1 WHERE id=$1', [riderId])

/** After a commit: refresh the ping cache first, then tell whoever is watching. */
export async function announce(orderId: string, riderId?: string | null) {
  try {
    if (riderId) await refreshActive(riderId)
    await publishOrder(orderId)
  } catch (err) {
    console.error('announce failed', (err as Error).message) // state is committed; the next ping catches up
  }
}

const iso = (d: Date | null) => d?.toISOString() ?? null

export async function viewOrder(orderId: string, actor?: Actor) {
  const o = await one(
    `SELECT o.*, r.name AS restaurant_name, r.lat, r.lng, d.name AS rider_name
       FROM orders o JOIN restaurants r ON r.id=o.restaurant_id LEFT JOIN riders d ON d.id=o.rider_id
      WHERE o.id=$1`, [orderId])
  if (!o) throw notFound('Order')
  if (actor) assertCanSee(actor, o)

  const live = !['DELIVERED', 'CANCELLED'].includes(o.status)
  const position = live && o.rider_id ? await positionOf(o.rider_id).catch(() => null) : null // no Redis: no position, but still an answer
  let seconds: number | null = null
  if (live) {
    if (o.rider_id) {
      const route = await activeOrders(o.rider_id)
      seconds = routeEtas(position ?? { lat: o.lat, lng: o.lng }, route).get(o.id) ?? null
    } else {
      const cookedSec = o.accepted_at ? (Date.now() - o.accepted_at.getTime()) / 1000 : 0
      const prepLeft = o.status === 'READY' ? 0 : o.prep_minutes * 60 - cookedSec
      seconds = unassignedEtaSec(prepLeft, { lat: o.lat, lng: o.lng }, { lat: o.drop_lat, lng: o.drop_lng })
    }
  }
  return {
    id: o.id as string,
    status: o.status as Status,
    total: o.total as number,
    currency: 'INR',
    payment_status: o.payment_status as string,
    customer_id: o.customer_id as string,
    restaurant_id: o.restaurant_id as string,
    rider_id: o.rider_id as string | null,
    items: o.items as any[],
    restaurant: { id: o.restaurant_id as string, name: o.restaurant_name as string, lat: o.lat as number, lng: o.lng as number },
    delivery: { lat: o.drop_lat as number, lng: o.drop_lng as number, address: o.drop_address as string | null },
    rider: o.rider_id
      ? { id: o.rider_id as string, name: o.rider_name as string, lat: position?.lat ?? null, lng: position?.lng ?? null, last_seen: position?.last_seen ?? null }
      : null,
    eta: etaView(seconds),
    prep_minutes: o.prep_minutes as number,
    promised_at: iso(o.promised_at)!,
    cancel_reason: o.cancel_reason as string | null,
    created_at: iso(o.created_at)!,
    paid_at: iso(o.paid_at),
    accepted_at: iso(o.accepted_at),
    ready_at: iso(o.ready_at),
    assigned_at: iso(o.assigned_at),
    picked_up_at: iso(o.picked_up_at),
    delivered_at: iso(o.delivered_at),
    cancelled_at: iso(o.cancelled_at),
  }
}
export type OrderView = Awaited<ReturnType<typeof viewOrder>>

export const etaView = (seconds: number | null) =>
  seconds === null ? null
  : { seconds, minutes: Math.max(1, Math.ceil(seconds / 60)), arrives_at: new Date(Date.now() + seconds * 1000).toISOString() }

export async function listOrders(actor: Actor, status: Status | undefined, limit: number) {
  const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[actor.role]
  return rows(
    `SELECT id, status, total, payment_status, restaurant_id, rider_id, created_at FROM orders
      WHERE ($1::text IS NULL OR status=$1) ${column ? `AND ${column}=$3` : ''}
      ORDER BY created_at DESC LIMIT $2`, column ? [status ?? null, limit, actor.id] : [status ?? null, limit])
}
