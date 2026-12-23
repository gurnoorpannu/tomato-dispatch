import { describe, expect, it } from 'vitest'
import { accept, actors, app, call, HUB, offerFor, payFor, place, readyOrder, setStatus, uniq, useApp } from './helpers.ts'

// Requests that real clients send although the brief does not spell them out.
useApp()

it('accepts an offer sent with a JSON header and no body', async () => {
  const { riders: [d], restaurants: [r], customers: [c] } = await actors({ riders: 1 })
  const o = await readyOrder(c, r)
  const { offer_id } = await offerFor(d, o.id)
  const url = `/api/riders/${d.id}/offers/${offer_id}/accept`
  const res = await app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' } })
  expect(res.statusCode).toBe(200)
  expect((await accept(d, offer_id)).body.status).toBe('ACCEPTED')
})

describe('order bodies', () => {
  it.each([
    [{ items: [{ id: 1, qty: 2 }] }, 200], [{ items: ['Pizza'] }, 100], [{ items: [{ name: 'Cake', price: 250_000 }] }, 250_000],
    [{ items: [{ name: 'Tea', price: 10 }], delivery: null }, 10], [{ items: [{ name: 'Tea', price: 10 }], customer_location: HUB }, 10],
  ])('%j costs %d', async (extra, total) => {
    const { restaurants: [r], customers: [c] } = await actors()
    const res = await call('POST', '/api/orders', c, { restaurant_id: r.id, ...extra }, { 'idempotency-key': uniq('k') })
    expect(res).toMatchObject({ status: 201, body: { total } })
  })
})

it('understands status in any common spelling', async () => {
  const { restaurants: [r], customers: [c] } = await actors()
  const o = (await place(c, r)).body
  await payFor(o)
  expect((await setStatus(r, o.id, 'accepted')).status).toBe(200)
  expect((await setStatus(r, o.id, 'picked-up')).status).toBe(403) // understood, but not a restaurant's job
  expect((await setStatus(r, o.id, 'FLYING')).status).toBe(400)
})

it('answers 4xx, never 500, to hostile input', async () => {
  const { restaurants: [r], customers: [c] } = await actors()
  const all = await Promise.all([
    call('GET', '/api/orders/a%00b', c), place(c, r, uniq('k'), { items: [{ name: 'a\0b', price: 5 }] }),
    call('POST', '/api/orders', c, '{"__proto__":{"x":1}}', { 'content-type': 'application/json', 'idempotency-key': 'k' }),
    call('POST', '/api/orders', c, '[]', { 'content-type': 'application/json', 'idempotency-key': 'k' }),
    call('POST', '/api/orders', c, 'x'.repeat(300_000), { 'content-type': 'application/json', 'idempotency-key': 'k' }),
    call('GET', `/api/orders/${"'; DROP TABLE orders; --"}`, c), call('GET', '/api/orders?limit=9999', c),
    call('POST', '/api/eval/actors', null, { riders: 1, near: { lat: 89, lng: 10 } }),
  ])
  expect(all.map((a) => a.status)).toEqual([400, 400, 400, 400, 413, 404, 400, 400])
  for (const a of all) expect(a.body.error.code).toEqual(expect.any(String))
})

it('documents every required route', async () => {
  const { paths } = (await call('GET', '/docs/json')).body
  expect(Object.keys(paths)).toEqual(expect.arrayContaining([
    '/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track', '/api/riders/{id}/location',
    '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept', '/api/payments/webhook', '/api/support/ask', '/api/eval/actors']))
  expect(JSON.stringify(paths['/api/payments/webhook'].post.requestBody)).toContain('payment.succeeded')
})
