import { expect, it } from 'vitest'
import { accept, actors, call, expectSound, offerFor, offersOf, ping, readyOrder, setStatus, sleep, until, useApp } from './helpers.ts'

useApp()

it('takes an uncollected order from a rider who vanished, but only when someone else can fetch it', async () => {
  const at = { lat: 14, lng: 77 }
  const { riders: [gone], restaurants: [r], customers: [c] } = await actors({ riders: 1, near: at })
  const o = await readyOrder(c, r, at)
  const first = await offerFor(gone, o.id)
  await accept(gone, first.offer_id)
  await sleep(6500) // offline after 4 s, lost 1 s later
  expect((await call('GET', `/api/orders/${o.id}`, c)).body.rider_id).toBe(gone.id)

  const { riders: [next] } = await actors({ riders: 1, near: at })
  const second = await offerFor(next, o.id)
  expect((await accept(next, second.offer_id)).status).toBe(200)
  expect((await accept(gone, first.offer_id)).body.error.code).toBe('OFFER_CLOSED')
  expect((await setStatus(gone, o.id, 'PICKED_UP')).status).toBe(403)
  expect((await setStatus(next, o.id, 'PICKED_UP')).status).toBe(200)
  await expectSound()
}, 20_000)

it('leaves the order with a rider who keeps pinging, or who already has the food', async () => {
  const at = { lat: 16, lng: 77 }
  const { riders: [a, b], restaurants: [r], customers: [c] } = await actors({ riders: 2, near: at, rider_capacity: 1 })
  const [x, y] = [await readyOrder(c, r, at), await readyOrder(c, r, at)]
  const take = async (id: string) => {
    const [who, f] = await until(async () => {
      for (const d of [a, b]) { const f = (await offersOf(d)).find((o) => o.order_id === id); if (f) return [d, f] as const }
    })
    await accept(who, f.offer_id)
    return who
  }
  const [pinging, carrying] = [await take(x.id), await take(y.id)]
  await setStatus(carrying, y.id, 'PICKED_UP')
  const { riders: [spare] } = await actors({ riders: 1, near: at })
  for (let i = 0; i < 14; i++) { await ping(pinging, at.lat, at.lng); await ping(spare, at.lat, at.lng); await sleep(500) }
  expect((await call('GET', `/api/orders/${x.id}`, c)).body.rider_id).toBe(pinging.id)
  expect((await call('GET', `/api/orders/${y.id}`, c)).body.rider_id).toBe(carrying.id)
  await expectSound()
}, 20_000)
