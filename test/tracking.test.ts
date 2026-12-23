import { beforeAll, describe, expect, it } from 'vitest'
import { keys, redis } from '../src/redis.ts'
import { routeEtas, travelSec, unassignedEtaSec } from '../src/geo.ts'
import { accept, actors, app, HUB, offerFor, ping, readyOrder, setStatus, until, useApp, type Who } from './helpers.ts'

useApp()
let base = ''
beforeAll(async () => { base = await app.listen({ port: 0, host: '127.0.0.1' }) })

async function watch(who: Who, orderId: string) {
  const res = await fetch(`${base}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${who.token}` } })
  expect(res.headers.get('content-type')).toContain('text/event-stream')
  const events: any[] = []
  const state = { ended: false }
  void (async () => {
    let text = ''
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk
      const parts = text.split('\n\n')
      text = parts.pop()!
      for (const p of parts) if (p.startsWith('data: ')) events.push(JSON.parse(p.slice(6)))
    }
    state.ended = true
  })()
  return { events, state }
}

it('streams status, moving rider and shrinking ETA until delivery', async () => {
  const { riders: [d], restaurants: [r], customers: [c] } = await actors({ riders: 1 })
  const o = await readyOrder(c, r)
  const { events, state } = await watch(c, o.id)
  await until(async () => events.length > 0)
  expect(events[0]).toMatchObject({ type: 'snapshot', status: 'READY', rider: null })
  await accept(d, (await offerFor(d, o.id)).offer_id)
  await until(async () => events.find((e) => e.rider?.id === d.id))
  await setStatus(d, o.id, 'PICKED_UP')
  const etas: number[] = []
  for (let i = 0; i <= 4; i++) {
    const at = { lat: HUB.lat + i * 0.0025, lng: HUB.lng + i * 0.0025 }
    await ping(d, at.lat, at.lng)
    etas.push((await until(async () => events.find((e) => e.type === 'location' && e.rider.lat === at.lat))).eta.seconds)
  }
  expect(etas).toEqual([...etas].sort((a, b) => b - a))
  expect(etas[0]).toBeGreaterThan(etas[4])
  await setStatus(d, o.id, 'DELIVERED')
  await until(async () => state.ended)
  expect(events.at(-1)).toMatchObject({ type: 'status', status: 'DELIVERED', eta: null })
  expect([...new Set(events.map((e) => e.status))]).toEqual(['READY', 'PICKED_UP', 'DELIVERED'])
})

it('a finished order sends its state and closes', async () => {
  const { restaurants: [r], customers: [c] } = await actors()
  const o = await readyOrder(c, r)
  await setStatus(r, o.id, 'CANCELLED')
  const { events, state } = await watch(c, o.id)
  await until(async () => state.ended)
  expect(events).toHaveLength(1)
  expect(events[0].status).toBe('CANCELLED')
})

it('never shows an order going backwards, even when updates overtake each other', async () => {
  const { riders: [d], restaurants: [r], customers: [c] } = await actors({ riders: 1 })
  const o = await readyOrder(c, r)
  await accept(d, (await offerFor(d, o.id)).offer_id)
  await setStatus(d, o.id, 'PICKED_UP')
  const { events } = await watch(c, o.id)
  await until(async () => events.length > 0)
  await redis.publish(keys.channel(o.id), JSON.stringify({ type: 'status', order_id: o.id, status: 'READY' }))
  await setStatus(d, o.id, 'DELIVERED')
  await until(async () => events.at(-1)?.status === 'DELIVERED')
  expect([...new Set(events.map((e) => e.status))]).toEqual(['PICKED_UP', 'DELIVERED'])
})

it('accepts the token in the URL for tracking only', async () => {
  const { restaurants: [r], customers: [c] } = await actors()
  const o = await readyOrder(c, r)
  await setStatus(r, o.id, 'CANCELLED')
  const get = (path: string) => fetch(`${base}${path}?access_token=${c.token}`).then((x) => x.status)
  expect(await get(`/api/orders/${o.id}/track`)).toBe(200)
  expect(await get(`/api/orders/${o.id}`)).toBe(401)
})

describe('ETA maths', () => {
  const north = (km: number) => ({ lat: HUB.lat + km / 111.2, lng: HUB.lng })
  it('3 km of city road takes roughly 11 minutes', () => {
    expect(travelSec(HUB, north(3)) / 60).toBeGreaterThan(9)
    expect(travelSec(HUB, north(3)) / 60).toBeLessThan(14)
  })
  it('a batched second drop waits for the first', () => {
    const etas = routeEtas(HUB, [
      { id: 'far', picked: true, pickup: HUB, drop: north(3) }, { id: 'near', picked: true, pickup: HUB, drop: north(1) }])
    expect(etas.get('far')! - etas.get('near')!).toBeGreaterThan(300)
  })
  it('overdue cooking never gives a negative wait', () => {
    expect(unassignedEtaSec(-5000, HUB, north(1))).toBe(unassignedEtaSec(0, HUB, north(1)))
  })
})
