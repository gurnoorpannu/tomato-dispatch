import { describe, expect, it } from 'vitest'
import { actors, call, payFor, place, setStatus, uniq, useApp, webhook } from './helpers.ts'

useApp({ worker: false })

describe('auth and validation', () => {
  it('registers, logs in and rejects a wrong password', async () => {
    const email = `${uniq('u')}@example.test`
    const made = await call('POST', '/api/auth/register', null, { role: 'customer', name: 'Asha', email, password: 'long-enough' })
    expect(made.status).toBe(201)
    expect((await call('GET', '/api/orders', made.body)).status).toBe(200)
    expect((await call('POST', '/api/auth/login', null, { email, password: 'long-enough' })).body.id).toBe(made.body.id)
    const bad = await call('POST', '/api/auth/login', null, { email, password: 'nope' })
    expect(bad).toMatchObject({ status: 401, body: { error: { code: 'BAD_CREDENTIALS' } } })
    expect((await call('POST', '/api/auth/register', null, { role: 'customer', name: 'B', email, password: 'long-enough' })).status).toBe(409)
  })
  it('nobody can register as admin', async () => {
    expect((await call('POST', '/api/auth/register', null, { role: 'admin', name: 'x', email: 'x@example.test', password: 'long-enough' })).status).toBe(400)
  })
  it('uses one error format everywhere', async () => {
    const { customers: [c], restaurants: [r], riders: [d] } = await actors({ riders: 1 })
    const bodies = await Promise.all([
      call('GET', '/api/orders/ord_missing', c), call('GET', '/api/nothing'), call('POST', '/api/orders', c, {}, { 'idempotency-key': 'k' }),
      call('POST', '/api/orders', null, {}), call('POST', '/api/orders', d, {}), call('POST', '/api/orders', c, '{bad', { 'content-type': 'application/json', 'idempotency-key': 'k' }),
      call('GET', '/api/orders', { id: 'x', token: 'not.a.token' }),
      call('POST', '/api/orders', c, { restaurant_id: r.id, items: [{ name: 'x', price: 1 }] }),
    ])
    expect(bodies.map((b) => b.status)).toEqual([404, 404, 400, 401, 403, 400, 401, 400])
    for (const b of bodies) expect(b.body.error).toMatchObject({ code: expect.any(String), message: expect.any(String), request_id: expect.any(String) })
  })
  it.each([
    { items: [] }, { items: [{ name: 'x', quantity: 0, price: 5 }] }, { items: [{ name: 'x', quantity: 1, price: -5 }] },
    { items: [{ name: 'x', quantity: 1.5, price: 5 }] }, { delivery: { lat: 200, lng: 0 } }, { items: 'dosa' }, { restaurant_id: 7 },
  ])('rejects bad order %j', async (extra) => {
    const { customers: [c], restaurants: [r] } = await actors()
    expect((await place(c, r, uniq('k'), extra)).status).toBe(400)
  })
  it('accepts common spellings and a missing address', async () => {
    const { customers: [c], restaurants: [r] } = await actors()
    const o = await call('POST', '/api/orders', c, { restaurantId: r.id, items: [{ name: 'Idli', qty: 3, unit_price: 40 }] }, { 'idempotency-key': uniq('k') })
    expect(o).toMatchObject({ status: 201, body: { status: 'PLACED', total: 120 } })
  })
  it('menu prices win over client prices', async () => {
    const { customers: [c] } = await actors()
    const r = (await call('POST', '/api/auth/register', null, { role: 'restaurant', name: 'R', email: `${uniq('r')}@example.test`, password: 'long-enough', lat: 12.97, lng: 77.59 })).body
    await call('PUT', `/api/restaurants/${r.id}/menu`, r, { items: [{ id: 'dosa', name: 'Dosa', price: 90 }] })
    const o = await place(c, r, uniq('k'), { items: [{ menu_item_id: 'dosa', quantity: 2, price: 1 }] })
    expect(o.body.total).toBe(180)
    expect((await place(c, r, uniq('k'), { items: [{ name: 'Gold', price: 1 }] })).body.error.code).toBe('UNKNOWN_ITEM')
  })
})

describe('idempotent creation', () => {
  it('needs the header', async () => {
    const { customers: [c], restaurants: [r] } = await actors()
    expect((await call('POST', '/api/orders', c, { restaurant_id: r.id, items: [{ name: 'a', price: 5 }] })).status).toBe(400)
  })
  it('30 simultaneous retries make one order', async () => {
    const { customers: [c], restaurants: [r] } = await actors()
    const key = uniq('same')
    const all = await Promise.all(Array.from({ length: 30 }, () => place(c, r, key)))
    expect(new Set(all.map((a) => a.body.id)).size).toBe(1)
    expect(all.filter((a) => a.status === 201)).toHaveLength(1)
    expect((await call('GET', '/api/orders', c)).body.orders).toHaveLength(1)
  })
  it('same key with another body is refused; another customer may use it', async () => {
    const { customers: [a, b], restaurants: [r] } = await actors({ customers: 2 })
    const key = uniq('k')
    const first = await place(a, r, key)
    expect((await place(a, r, key, { items: [{ name: 'Other', price: 9 }] })).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    expect((await place(b, r, key)).body.id).not.toBe(first.body.id)
  })
})

describe('state machine', () => {
  it('blocks acceptance before payment, then allows it', async () => {
    const { customers: [c], restaurants: [r] } = await actors()
    const o = (await place(c, r)).body
    expect((await setStatus(r, o.id, 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED')
    await payFor(o)
    expect((await setStatus(r, o.id, 'ACCEPTED')).body.status).toBe('ACCEPTED')
  })
  it('rejects skips, repeats and backward moves', async () => {
    const { customers: [c], restaurants: [r] } = await actors()
    const o = (await place(c, r)).body
    await payFor(o)
    expect((await setStatus(r, o.id, 'READY')).status).toBe(409)
    await setStatus(r, o.id, 'ACCEPTED')
    expect((await setStatus(r, o.id, 'ACCEPTED')).body.error).toMatchObject({ code: 'ILLEGAL_TRANSITION', details: { from: 'ACCEPTED' } })
    await setStatus(r, o.id, 'READY')
    expect((await setStatus(r, o.id, 'ACCEPTED')).status).toBe(409)
    expect((await setStatus(c, o.id, 'CANCELLED')).status).toBe(403) // too late for the customer
  })
  it('keeps roles and strangers out', async () => {
    const { customers: [c, other], restaurants: [r, r2], riders: [d] } = await actors({ customers: 2, restaurants: 2, riders: 1 })
    const o = (await place(c, r)).body
    await payFor(o)
    for (const [who, s] of [[c, 'ACCEPTED'], [r, 'DELIVERED'], [r2, 'ACCEPTED'], [other, 'CANCELLED'], [d, 'PICKED_UP']] as const)
      expect((await setStatus(who, o.id, s)).status).toBe(403)
    expect((await call('GET', `/api/orders/${o.id}`, other)).status).toBe(403)
    expect((await call('GET', `/api/orders/${o.id}/track`, other)).status).toBe(403)
  })
  it('cancelling a paid order queues a refund and is final', async () => {
    const { customers: [c], restaurants: [r] } = await actors()
    const o = (await place(c, r)).body
    await payFor(o)
    expect((await setStatus(c, o.id, 'CANCELLED')).body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_PENDING' })
    expect((await setStatus(r, o.id, 'ACCEPTED')).status).toBe(409)
  })
  it('two simultaneous transitions: one wins', async () => {
    const { customers: [c], restaurants: [r] } = await actors()
    const o = (await place(c, r)).body
    await payFor(o)
    const res = await Promise.all([setStatus(r, o.id, 'ACCEPTED'), setStatus(c, o.id, 'CANCELLED'), setStatus(r, o.id, 'ACCEPTED')])
    expect(res.filter((x) => x.body.status === 'ACCEPTED').length).toBeLessThanOrEqual(1)
    const { decisions } = (await call('GET', `/api/orders/${o.id}/dispatch`, r)).body
    expect(decisions).toEqual([])
  })
})

describe('payment webhook', () => {
  const setup = async () => {
    const { customers: [c], restaurants: [r] } = await actors()
    return { c, r, o: (await place(c, r)).body }
  }
  const event = (o: any, id = uniq('evt'), amount = o.total) => ({ id, type: 'payment.succeeded', data: { order_id: o.id, amount } })
  const paid = async (o: any, c: any) => (await call('GET', `/api/orders/${o.id}`, c)).body.payment_status

  it('rejects forged, unsigned, altered and old signatures', async () => {
    const { o, c } = await setup()
    const old = Math.floor(Date.now() / 1000) - 3600
    const tries = [
      await webhook(event(o), { secret: 'wrong' }), await webhook(event(o), { signature: '' }), await webhook(event(o), { signature: 't=1' }),
      await webhook(event(o), { signature: `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` }),
      await webhook(event(o), { t: old }), await webhook(event(o), { t: old + 7200 }),
    ]
    expect(tries.map((t) => t.status)).toEqual([401, 401, 401, 401, 401, 401])
    expect(await paid(o, c)).toBe('PENDING')
  })
  it('counts one event once, even 20 at a time', async () => {
    const { o, c } = await setup()
    const e = event(o)
    const res = await Promise.all(Array.from({ length: 20 }, () => webhook(e)))
    expect(res.every((r) => r.status === 200)).toBe(true)
    expect(res.filter((r) => r.body.outcome === 'paid')).toHaveLength(1)
    expect(await paid(o, c)).toBe('PAID')
  })
  it('refuses a wrong amount, a reused id and an unknown order', async () => {
    const { o, c } = await setup()
    const id = uniq('evt')
    expect((await webhook(event(o, id, 1))).body.error.code).toBe('AMOUNT_MISMATCH')
    expect(await paid(o, c)).toBe('PENDING')
    expect((await webhook(event(o, id))).body.outcome).toBe('paid') // the failed try did not burn the id
    expect((await webhook(event(o, id, 2))).body.error.code).toBe('EVENT_ID_REUSED')
    expect((await webhook(event({ id: 'ord_none', total: 5 }))).status).toBe(404)
    expect((await webhook({ id: uniq('evt'), type: 'payment.failed', data: {} })).body.outcome).toBe('ignored')
  })
  it('payment after cancellation goes to refund', async () => {
    const { o, c } = await setup()
    await setStatus(c, o.id, 'CANCELLED')
    expect((await payFor(o)).body.outcome).toBe('refund_pending')
  })
})

it('limits login attempts', async () => {
  const res = []
  for (let i = 0; i < 25; i++) res.push(await call('POST', '/api/auth/login', null, { email: 'a@example.test', password: 'x' }))
  expect(res.at(-1)).toMatchObject({ status: 429, body: { error: { code: 'RATE_LIMITED' } } })
})
