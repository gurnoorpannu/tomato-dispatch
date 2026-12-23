import { expect, it } from 'vitest'
import { app, call, expectSound, until, useApp } from './helpers.ts'

useApp()

it('serves the page and its files without a token', async () => {
  for (const [url, type] of [['/', 'text/html'], ['/live.js', 'javascript'], ['/live.css', 'text/css'], ['/leaflet.js', 'javascript'],
    ['/icons/rider.png', 'image/png'], ['/icons/customer-table.png', 'image/png'], ['/icons/customer-waving.png', 'image/png'], ['/icons/bag.png', 'image/png'], ['/icons/restaurant.svg', 'image/svg+xml']])
    expect((await app.inject({ method: 'GET', url })).headers['content-type']).toContain(type)
})

it('an empty system has nothing to show', async () => {
  expect((await call('GET', '/api/live')).body).toMatchObject({ area: null, demo: { running: false }, riders: [], orders: [], feed: [] })
})

it('runs one demo at a time and shows it without full ids', async () => {
  const starts = await Promise.all([call('POST', '/api/demo'), call('POST', '/api/demo'), call('POST', '/api/demo')])
  expect(starts.filter((s) => s.body.started)).toHaveLength(1)
  const live = await until(async () => {
    const { body } = await call('GET', '/api/live')
    return body.feed.some((e: any) => e.type === 'PICKED_UP') && body
  }, 18_000)
  expect(live.demo.running).toBe(true)
  expect(live.riders).toHaveLength(30)
  expect(live.orders.length).toBeGreaterThan(0)
  expect(live.riders.filter((r: any) => r.way?.length > 1).length).toBeGreaterThan(0) // riders on a job follow streets
  expect(live.feed.map((e: any) => e.type)).toContain('ASSIGNED')
  expect(JSON.stringify(live)).not.toMatch(/(ord|rid|res|cus)_/)
  await expectSound()
})
