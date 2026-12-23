import { expect, it } from 'vitest'
import { dispatchOrder, expireOffer } from '../src/dispatch.ts'
import { rows } from '../src/db.ts'
import { nearestOnline } from '../src/locations.ts'
import { keys, redis } from '../src/redis.ts'
import { accept, actors, call, expectSound, offerFor, offersOf, ping, readyOrder, setStatus, sleep, until, useApp } from './helpers.ts'

useApp()
let zone = 0
/** Each test plays in its own part of the map. */
const spot = () => ({ lat: 10 + ++zone * 0.5, lng: 77 })
const order = async (c: any, r: any, at: { lat: number; lng: number }) => {
  const { place, payFor } = await import('./helpers.ts')
  const o = (await place(c, r, undefined, { delivery: { lat: at.lat + 0.01, lng: at.lng } })).body
  await payFor(o); await setStatus(r, o.id, 'ACCEPTED'); await setStatus(r, o.id, 'READY')
  return o as { id: string }
}

it('offers to the nearest rider and hands the order over', async () => {
  const at = spot()
  const { riders: [far, near], restaurants: [r], customers: [c] } = await actors({ riders: 2, near: at })
  await ping(far, at.lat + 0.03, at.lng); await ping(near, at.lat + 0.002, at.lng)
  const o = await order(c, r, at)
  const offer = await offerFor(near, o.id)
  expect(await offersOf(far)).toEqual([])
  expect((await accept(far, offer.offer_id)).status).toBe(404)
  expect((await accept(near, offer.offer_id)).status).toBe(200)
  expect((await accept(near, offer.offer_id)).status).toBe(200) // app retry
  expect((await call('GET', `/api/orders/${o.id}`, c)).body.rider_id).toBe(near.id)
  expect((await setStatus(far, o.id, 'PICKED_UP')).status).toBe(403)
  expect((await setStatus(near, o.id, 'PICKED_UP')).status).toBe(200)
  expect((await setStatus(near, o.id, 'DELIVERED')).status).toBe(200)
  expect((await setStatus(near, o.id, 'DELIVERED')).status).toBe(409)
  await expectSound()
})

it('moves on after the timeout and refuses a late accept', async () => {
  const at = spot()
  const { riders: [a, b], restaurants: [r], customers: [c] } = await actors({ riders: 2, near: at })
  await ping(a, at.lat + 0.001, at.lng); await ping(b, at.lat + 0.01, at.lng)
  const o = await order(c, r, at)
  const first = await offerFor(a, o.id)
  const second = await offerFor(b, o.id, 5000)
  expect((await accept(a, first.offer_id)).body.error.code).toBe('OFFER_EXPIRED')
  expect((await accept(b, second.offer_id)).status).toBe(200)
  const why = (await call('GET', `/api/orders/${o.id}/dispatch`, r)).body
  expect(why.offers.map((x: any) => x.status)).toEqual(['EXPIRED', 'ACCEPTED'])
  await expectSound()
})

it('a decline goes to the next rider at once', async () => {
  const at = spot()
  const { riders: [a, b], restaurants: [r], customers: [c] } = await actors({ riders: 2, near: at })
  await ping(a, at.lat + 0.001, at.lng); await ping(b, at.lat + 0.01, at.lng)
  const o = await order(c, r, at)
  const offer = await offerFor(a, o.id)
  expect((await call('POST', `/api/riders/${a.id}/offers/${offer.offer_id}/decline`, a)).status).toBe(200)
  await offerFor(b, o.id, 1500)
})

it('accept racing the timer: exactly one outcome, every time', async () => {
  const at = spot()
  const { riders, restaurants: [r], customers: [c] } = await actors({ riders: 12, near: at, rider_capacity: 1 })
  const orders = await Promise.all(Array.from({ length: 12 }, () => order(c, r, at)))
  await until(async () => (await rows(`SELECT 1 FROM offers WHERE order_id = ANY($1)`, [orders.map((o) => o.id)])).length >= 12)
  const offers = await rows(`SELECT id, rider_id FROM offers WHERE order_id = ANY($1) AND status='PENDING'`, [orders.map((o) => o.id)])
  await rows(`UPDATE offers SET expires_at = clock_timestamp() + interval '15 ms' WHERE id = ANY($1)`, [offers.map((o) => o.id)])
  await sleep(8)
  await Promise.all(offers.flatMap((f) => {
    const rider = riders.find((x) => x.id === f.rider_id)!
    return [accept(rider, f.id), expireOffer(f.id), accept(rider, f.id), expireOffer(f.id)]
  }))
  await expectSound()
})

it('30 parallel dispatches of one order make one offer', async () => {
  const at = spot()
  const { restaurants: [r], customers: [c], riders } = await actors({ riders: 10, near: at })
  const o = await order(c, r, at)
  await Promise.all(Array.from({ length: 30 }, () => dispatchOrder(o.id)))
  const live = await rows(`SELECT rider_id FROM offers WHERE order_id=$1 AND status='PENDING'`, [o.id])
  expect(live).toHaveLength(1)
  expect(riders.map((x) => x.id)).toContain(live[0].rider_id)
  await expectSound()
})

it('never exceeds capacity, and waiting orders go out when a slot frees up', async () => {
  const at = spot()
  const { riders: [d], restaurants: [r], customers: [c] } = await actors({ riders: 1, near: at, rider_capacity: 2 })
  const orders = await Promise.all(Array.from({ length: 5 }, () => order(c, r, at)))
  await until(async () => (await offersOf(d)).length === 2)
  const got = await offersOf(d)
  await Promise.all(got.map((f) => accept(d, f.offer_id)))
  await sleep(700)
  expect(await offersOf(d)).toEqual([])
  await ping(d, at.lat, at.lng)
  await setStatus(d, got[0].order_id, 'PICKED_UP'); await setStatus(d, got[0].order_id, 'DELIVERED')
  await until(async () => (await offersOf(d)).length === 1, 4000)
  expect(orders).toHaveLength(5)
  await expectSound()
})

it('ignores silent and far-away riders', async () => {
  const at = spot()
  const { riders: [silent, far], restaurants: [r], customers: [c] } = await actors({ riders: 2, near: at })
  await sleep(4200) // the offline limit is 4 seconds in tests
  await ping(far, at.lat + 0.3, at.lng)
  const o = await order(c, r, at)
  await sleep(700)
  expect([...(await offersOf(silent)), ...(await offersOf(far))]).toEqual([])
  expect((await call('GET', `/api/riders/${silent.id}`, silent)).body.online).toBe(false)
  await ping(silent, at.lat, at.lng)
  await offerFor(silent, o.id)
})

it('prefers a rider who still pings over a nearer one who went quiet', async () => {
  const at = spot()
  const { riders: [quiet, live], restaurants: [r], customers: [c] } = await actors({ riders: 2, near: at })
  await ping(quiet, at.lat, at.lng)
  await sleep(2200) // stale after 2 seconds in tests, offline after 4
  await ping(live, at.lat + 0.01, at.lng)
  const o = await order(c, r, at)
  await offerFor(live, o.id, 1000)
})

it('cancelling frees the rider and withdraws the offer', async () => {
  const at = spot()
  const { riders: [d], restaurants: [r], customers: [c] } = await actors({ riders: 1, near: at })
  const [o1, o2] = [await order(c, r, at), await order(c, r, at)]
  await accept(d, (await offerFor(d, o1.id)).offer_id)
  const open = await offerFor(d, o2.id)
  await Promise.all([setStatus(r, o1.id, 'CANCELLED'), setStatus(r, o2.id, 'CANCELLED')])
  expect((await accept(d, open.offer_id)).body.error.code).toBe('OFFER_CLOSED')
  expect((await call('GET', `/api/riders/${d.id}`, d)).body.load).toBe(0)
  await expectSound()
})

it('batches a second order from the same restaurant onto the same rider', async () => {
  const at = spot()
  const { riders: [a, b], restaurants: [r], customers: [c] } = await actors({ riders: 2, near: at })
  await ping(a, at.lat + 0.004, at.lng); await ping(b, at.lat + 0.008, at.lng)
  const o1 = await order(c, r, at)
  await accept(a, (await offerFor(a, o1.id)).offer_id)
  await ping(b, at.lat + 0.001, at.lng) // b is now nearer, but a is already going there
  await order(c, r, at).then((o2) => offerFor(a, o2.id))
})

it('a pile of unserved old orders does not starve a fresh one', async () => {
  const { sweep } = await import('../src/dispatch.ts')
  const nowhere = spot(), at = spot()
  const lost = await actors({ near: nowhere })
  const old = await order(lost.customers[0], lost.restaurants[0], nowhere)
  await rows(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, items, total, drop_lat, drop_lng, prep_minutes, idempotency_key, request_hash, promised_at, ready_at)
     SELECT 'ord_old' || n, customer_id, restaurant_id, status, payment_status, items, total, drop_lat, drop_lng, prep_minutes, 'old' || n, 'x', now(), now() - interval '1 hour'
       FROM orders, generate_series(1, 600) n WHERE id=$1`, [old.id])
  const { riders: [d], restaurants: [r], customers: [c] } = await actors({ riders: 1, near: at, rider_capacity: 1 })
  const first = await order(c, r, at)
  await accept(d, (await offerFor(d, first.id)).offer_id)
  const second = await order(c, r, at) // must wait, and is found again only by the sweeper
  await sleep(300)
  await setStatus(d, first.id, 'PICKED_UP'); await setStatus(d, first.id, 'DELIVERED')
  await sweep()
  await offerFor(d, second.id, 3000)
  await rows(`UPDATE orders SET status='CANCELLED' WHERE id LIKE 'ord_old%'`) // out of the way of later tests
})

it('strangers cannot act for a rider', async () => {
  const { riders: [a, b], customers: [c] } = await actors({ riders: 2, near: spot() })
  expect((await call('POST', `/api/riders/${a.id}/location`, b, { lat: 1, lng: 1 })).status).toBe(403)
  expect((await call('GET', `/api/riders/${a.id}/offers`, c)).status).toBe(403)
  expect((await call('POST', `/api/riders/${a.id}/location`, a, { lat: 91, lng: 1 })).status).toBe(400)
})

it('stress: 120 orders, 40 riders, half the riders ignore offers', async () => {
  const at = spot()
  const { riders, restaurants, customers } = await actors({ riders: 40, restaurants: 5, customers: 10, near: at })
  const wins = new Map<string, string[]>()
  let done = 0
  let running = true
  const loops = riders.map(async (d, i) => {
    while (running) {
      await ping(d, at.lat + (i % 10) * 0.001, at.lng)
      for (const f of await offersOf(d)) {
        if (Math.random() < 0.3) continue
        const [x] = await Promise.all([accept(d, f.offer_id), accept(d, f.offer_id)])
        if (x.status !== 200) continue
        wins.set(f.order_id, [...(wins.get(f.order_id) ?? []), d.id])
        await setStatus(d, f.order_id, 'PICKED_UP')
        if ((await setStatus(d, f.order_id, 'DELIVERED')).status === 200) done++
      }
      await sleep(60)
    }
  })
  await Promise.all(Array.from({ length: 120 }, (_, i) => order(customers[i % 10], restaurants[i % 5], at)))
  await until(async () => done >= 120, 15_000).finally(() => { running = false })
  await Promise.all(loops)
  expect([...wins.values()].every((w) => new Set(w).size === 1)).toBe(true)
  expect(wins.size).toBe(120)
  await expectSound()
}, 30_000)

it('a crowd of riders who left does not hide one who is online farther away', async () => {
  const at = spot()
  const left = redis.multi()
  for (let i = 0; i < 300; i++) left.geoadd(keys.geo, at.lng, at.lat, `gone${i}`).zadd(keys.seen, Date.now() - 60_000, `gone${i}`)
  await left.exec()
  const { riders: [d] } = await actors({ riders: 1, near: at })
  await ping(d, at.lat + 0.02, at.lng)
  expect((await nearestOnline(at, 5000)).map((r) => r.id)).toEqual([d.id])
})
