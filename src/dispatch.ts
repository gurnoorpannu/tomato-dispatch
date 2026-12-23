import { Worker } from 'bullmq'
import type { Actor } from './auth.ts'
import { newId } from './auth.ts'
import { config } from './config.ts'
import { one, pool, rows, tx, type Db } from './db.ts'
import { AppError, conflict, notFound } from './errors.ts'
import { distanceM } from './geo.ts'
import { nearestOnline, reapSilentRiders, silentAmong } from './locations.ts'
import { announce, logEvent, releaseSlot } from './orders.ts'
import { connection, enqueueDispatch, enqueueExpiry, type DispatchJob } from './queue.ts'

/*
 * Lock order everywhere: order row, then offer row, then one rider row.
 * No transaction ever holds two riders, so dispatches cannot deadlock.
 *
 * riders.load counts live offers plus orders in hand. The slot is reserved when
 * the offer is made, so a rider can always honour an offer they accept.
 */

const BATCH_DROP_M = 2000 // second drop must be this close to the first
const BATCH_HEAD_START_M = 1500 // how much farther a batching rider may be and still win

type Verdict = 'eligible' | 'at_capacity' | 'cooling_down'
type Candidate = {
  rider_id: string; distance_m: number; load: number; capacity: number
  tries: number; batch: boolean; stale: boolean; verdict: Verdict
}

async function gather(order: any) {
  const spot = { lat: order.lat, lng: order.lng }
  let radius = config.radiusM
  let near = await nearestOnline(spot, radius)

  // Surge: more orders waiting around here than free slots. Look farther out for riders.
  const waiting = (await one(
    `SELECT count(*) AS n FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
      WHERE o.status='READY' AND o.rider_id IS NULL AND r.lat BETWEEN $1-0.05 AND $1+0.05 AND r.lng BETWEEN $2-0.05 AND $2+0.05`,
    [spot.lat, spot.lng])).n as number
  const free = near.length
    ? (await one('SELECT coalesce(sum(capacity-load),0) AS n FROM riders WHERE id = ANY($1)', [near.map((n) => n.id)])).n as number
    : 0
  const surge = waiting >= 3 && waiting > free
  if (surge) near = await nearestOnline(spot, (radius = config.surgeRadiusM), 500)
  if (!near.length) return { candidates: [] as Candidate[], radius, surge }

  const info = new Map((await rows(
    `SELECT r.id, r.load, r.capacity, coalesce(t.tries,0) AS tries,
            coalesce(t.last > now() - make_interval(secs => $3), false) AS cooling,
            b.drop_lat, b.drop_lng
       FROM riders r
       LEFT JOIN (SELECT rider_id, count(*) AS tries, max(responded_at) AS last FROM offers WHERE order_id=$2 GROUP BY rider_id) t
              ON t.rider_id = r.id
       LEFT JOIN LATERAL (SELECT drop_lat, drop_lng FROM orders
                           WHERE rider_id = r.id AND status='READY' AND restaurant_id=$4 LIMIT 1) b ON true
      WHERE r.id = ANY($1)`,
    [near.map((n) => n.id), order.id, config.reofferCooldownSec, order.restaurant_id])).map((r) => [r.id, r]))

  const freshSince = Date.now() - config.riderStaleSec * 1000
  const candidates = near.flatMap((n): Candidate[] => {
    const r = info.get(n.id)
    if (!r) return []
    const batch = r.drop_lat !== null &&
      distanceM({ lat: r.drop_lat, lng: r.drop_lng }, { lat: order.drop_lat, lng: order.drop_lng }) <= BATCH_DROP_M
    const verdict: Verdict = r.load >= r.capacity ? 'at_capacity' : r.cooling ? 'cooling_down' : 'eligible'
    return [{ rider_id: n.id, distance_m: n.distance_m, load: r.load, capacity: r.capacity, tries: r.tries, batch, stale: n.seen < freshSince, verdict }]
  })
  const cost = (c: Candidate) => c.distance_m - (c.batch ? BATCH_HEAD_START_M : 0)
  // Not asked yet first, then riders whose pings still arrive, then nearest.
  candidates.sort((a, b) => a.tries - b.tries || Number(a.stale) - Number(b.stale) || cost(a) - cost(b))
  return { candidates, radius, surge }
}

const saveDecision = (db: Db, orderId: string, outcome: string, riderId: string | null, g: Awaited<ReturnType<typeof gather>>) =>
  db.query('INSERT INTO dispatch_decisions (order_id, outcome, rider_id, radius_m, surge, candidates) VALUES ($1,$2,$3,$4,$5,$6)',
    [orderId, outcome, riderId, g.radius, g.surge, JSON.stringify(g.candidates.slice(0, 10))])

export type DispatchResult = 'offered' | 'no_rider' | 'not_needed'

/** Offer a READY order to the best rider. Safe to run any number of times, in parallel. */
export async function dispatchOrder(orderId: string): Promise<DispatchResult> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const order = await one(
      `SELECT o.*, r.lat, r.lng, EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING') AS offered
         FROM orders o JOIN restaurants r ON r.id=o.restaurant_id WHERE o.id=$1`, [orderId])
    if (!order || order.status !== 'READY' || order.rider_id || order.offered) return 'not_needed'

    const found = await gather(order)
    const pick = found.candidates.find((c) => c.verdict === 'eligible')
    if (!pick) {
      const last = await one('SELECT outcome FROM dispatch_decisions WHERE order_id=$1 ORDER BY id DESC LIMIT 1', [orderId])
      if (last?.outcome !== 'NO_RIDER') await saveDecision(pool, orderId, 'NO_RIDER', null, found)
      return 'no_rider' // the sweeper tries again every second
    }

    const offerId = newId('off')
    const result = await tx(async (db) => {
      const fresh = await one('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [orderId], db)
      const live = await one(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId], db)
      if (fresh.status !== 'READY' || fresh.rider_id || live) return 'not_needed' as const
      // Another order may have taken the last slot since we looked: then choose again.
      const slot = await one('UPDATE riders SET load=load+1 WHERE id=$1 AND load<capacity RETURNING id', [pick.rider_id], db)
      if (!slot) return 'retry' as const
      await db.query(
        `INSERT INTO offers (id, order_id, rider_id, distance_m, batched, expires_at)
         VALUES ($1,$2,$3,$4,$5, clock_timestamp() + make_interval(secs => $6))`,
        [offerId, orderId, pick.rider_id, pick.distance_m, pick.batch, config.offerTtlSec])
      await logEvent(db, orderId, 'OFFERED', null, { rider_id: pick.rider_id, distance_m: pick.distance_m })
      await saveDecision(db, orderId, 'OFFERED', pick.rider_id, found)
      return 'offered' as const
    })
    if (result === 'retry') continue
    if (result === 'offered') await enqueueExpiry(offerId, config.offerTtlSec * 1000 + 50)
    return result
  }
  return 'no_rider'
}

async function lockOffer(db: Db, offerId: string, orderId: string) {
  const order = await one('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId], db)
  const offer = await one('SELECT *, expires_at <= clock_timestamp() AS late FROM offers WHERE id=$1 FOR UPDATE', [offerId], db)
  return { order, offer }
}
async function closeOffer(db: Db, offer: any, status: 'EXPIRED' | 'DECLINED', actor: Actor | null) {
  await db.query('UPDATE offers SET status=$2, responded_at=clock_timestamp() WHERE id=$1', [offer.id, status])
  await releaseSlot(db, offer.rider_id)
  await logEvent(db, offer.order_id, `OFFER_${status}`, actor, { rider_id: offer.rider_id })
}

/** Timer and accept lock the same rows, so exactly one of them wins. */
export async function expireOffer(offerId: string) {
  const orderId = (await one('SELECT order_id FROM offers WHERE id=$1', [offerId]))?.order_id
  if (!orderId) return
  const expired = await tx(async (db) => {
    const { offer } = await lockOffer(db, offerId, orderId)
    if (offer.status !== 'PENDING' || !offer.late) return false
    await closeOffer(db, offer, 'EXPIRED', null)
    return true
  })
  if (expired) await enqueueDispatch(orderId)
}

async function ownOffer(riderId: string, offerId: string) {
  const o = await one('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId])
  if (!o) throw notFound('Offer')
  return o.order_id as string
}

export async function acceptOffer(actor: Actor, riderId: string, offerId: string) {
  const orderId = await ownOffer(riderId, offerId)
  const outcome = await tx(async (db): Promise<'accepted' | 'repeat' | 'late' | AppError> => {
    const { order, offer } = await lockOffer(db, offerId, orderId)
    if (offer.status === 'ACCEPTED') return 'repeat' // the rider's app retried
    if (offer.status === 'EXPIRED') return expiredError()
    if (offer.status !== 'PENDING') return conflict('OFFER_CLOSED', `This offer is ${offer.status.toLowerCase()}`)
    if (offer.late) { // the timer has not fired yet, but the 30 seconds are over
      await closeOffer(db, offer, 'EXPIRED', null)
      return 'late'
    }
    const won = await one(
      `UPDATE orders SET rider_id=$2, assigned_at=clock_timestamp(), rider_silent_since=NULL
        WHERE id=$1 AND rider_id IS NULL AND status='READY' RETURNING id`, [orderId, riderId], db)
    if (!won) throw conflict('ORDER_NOT_AVAILABLE', `The order is ${order.status} and cannot be assigned`)
    await db.query(`UPDATE offers SET status='ACCEPTED', responded_at=clock_timestamp() WHERE id=$1`, [offerId])
    await logEvent(db, orderId, 'ASSIGNED', actor, { rider_id: riderId })
    return 'accepted'
  })
  if (outcome instanceof AppError) throw outcome
  if (outcome === 'late') {
    await enqueueDispatch(orderId)
    throw expiredError()
  }
  if (outcome === 'accepted') await announce(orderId, riderId)
  return { offer_id: offerId, order_id: orderId, rider_id: riderId, status: 'ACCEPTED' as const }
}
const expiredError = () => conflict('OFFER_EXPIRED', 'The time to accept is over and the order has moved on')

export async function declineOffer(actor: Actor, riderId: string, offerId: string) {
  const orderId = await ownOffer(riderId, offerId)
  await tx(async (db) => {
    const { offer } = await lockOffer(db, offerId, orderId)
    if (offer.status !== 'PENDING') throw conflict('OFFER_CLOSED', `This offer is ${offer.status.toLowerCase()}`)
    await closeOffer(db, offer, 'DECLINED', actor)
  })
  await enqueueDispatch(orderId)
  return { offer_id: offerId, order_id: orderId, rider_id: riderId, status: 'DECLINED' as const }
}

export const liveOffers = (riderId: string) => rows(
  `SELECT f.id AS offer_id, f.order_id, f.distance_m, f.batched, f.expires_at, r.name AS restaurant_name, r.lat, r.lng,
          o.drop_lat, o.drop_lng
     FROM offers f JOIN orders o ON o.id=f.order_id JOIN restaurants r ON r.id=o.restaurant_id
    WHERE f.rider_id=$1 AND f.status='PENDING' AND f.expires_at > clock_timestamp() ORDER BY f.created_at`, [riderId])

/**
 * A rider accepted and then vanished, with the food still at the restaurant: give the order to
 * someone else. The silence is noted in Postgres, so an emptied Redis cannot make everyone look
 * lost: riders who are there ping within seconds and the note is cleared.
 */
export async function releaseLostOrders() {
  const held = await rows(
    `SELECT o.id, o.rider_id, o.rider_silent_since AS since, r.lat, r.lng,
            coalesce(o.rider_silent_since < now() - make_interval(secs => $1), false) AS lost
       FROM orders o JOIN restaurants r ON r.id=o.restaurant_id WHERE o.status='READY' AND o.rider_id IS NOT NULL`, [config.riderLostSec])
  const silent = await silentAmong([...new Set(held.map((o) => o.rider_id as string))])
  const note = (list: any[], value: string) => list.length
    ? rows(`UPDATE orders SET rider_silent_since=${value} WHERE id = ANY($1) AND rider_id IS NOT NULL`, [list.map((o) => o.id)]) : null
  await note(held.filter((o) => !o.since && silent.has(o.rider_id)), 'now()')
  await note(held.filter((o) => o.since && !silent.has(o.rider_id)), 'NULL')

  for (const o of held.filter((o) => o.lost && silent.has(o.rider_id))) {
    const fresh = (await nearestOnline(o, config.radiusM)).filter((n) => n.seen > Date.now() - config.riderStaleSec * 1000)
    // With nobody else around, the first rider coming back is the best hope.
    if (!await one('SELECT 1 FROM riders WHERE id = ANY($1) AND load < capacity LIMIT 1', [fresh.map((n) => n.id)])) continue
    const released = await tx(async (db) => {
      const now = await one('SELECT status, rider_id, rider_silent_since FROM orders WHERE id=$1 FOR UPDATE', [o.id], db)
      if (now.status !== 'READY' || now.rider_id !== o.rider_id || !now.rider_silent_since) return false
      await db.query('UPDATE orders SET rider_id=NULL, assigned_at=NULL, rider_silent_since=NULL WHERE id=$1', [o.id])
      await db.query(`UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='ACCEPTED'`, [o.id])
      await releaseSlot(db, o.rider_id)
      await logEvent(db, o.id, 'RIDER_LOST', null, { rider_id: o.rider_id })
      return true
    })
    if (!released) continue
    await announce(o.id, o.rider_id)
    await enqueueDispatch(o.id)
  }
}

/**
 * The safety net. Everything it needs is in Postgres, so a crash, a lost job or an
 * emptied Redis only delays an order. It also retries orders that had no free rider.
 */
export async function sweep() {
  const overdue = await rows(
    `SELECT id FROM offers WHERE status='PENDING' AND expires_at < clock_timestamp() - interval '500 ms' ORDER BY expires_at LIMIT 200`)
  for (const o of overdue) await expireOffer(o.id)
  // Old orders nobody can serve get a rotating share, so a pile of them cannot starve fresh ones.
  const unserved = `SELECT o.id FROM orders o WHERE o.status='READY' AND o.rider_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')`
  const waiting = await rows(
    `(${unserved} AND o.ready_at > now() - interval '10 minutes' ORDER BY o.ready_at LIMIT 300)
     UNION ALL
     (${unserved} AND o.ready_at <= now() - interval '10 minutes' ORDER BY random() LIMIT 30)`)
  await Promise.all(waiting.map((o) => enqueueDispatch(o.id)))
  await releaseLostOrders()
}

export function startWorker() {
  const worker = new Worker<DispatchJob>('dispatch', async (job) => {
    if ('offerId' in job.data) await expireOffer(job.data.offerId)
    else await dispatchOrder(job.data.orderId)
  }, { connection, prefix: config.prefix, concurrency: config.dispatchConcurrency, lockDuration: 10_000, stalledInterval: 10_000 })
  worker.on('failed', (job, err) => console.error('dispatch job failed', job?.data, err.message))
  worker.on('error', (err) => console.error('worker error', err.message))

  let sweeping: Promise<void> | null = null
  const timer = setInterval(() => {
    sweeping ??= sweep().catch((err) => console.error('sweep failed', err.message)).finally(() => { sweeping = null })
  }, config.sweepMs)
  const reaper = setInterval(() => reapSilentRiders().catch((err) => console.error('reap failed', err.message)), 30_000)

  return async () => {
    clearInterval(timer)
    clearInterval(reaper)
    await sweeping
    await worker.close()
  }
}
