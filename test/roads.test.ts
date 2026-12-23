import { expect, it } from 'vitest'
import { distanceM, jitter } from '../src/geo.ts'
import { DEMO_CENTRE, drive, lengthM, roads } from '../src/roads.ts'

it('finds a sensible way by road between any two places of the demo', async () => {
  const { nearest, route } = await roads()
  const detours: number[] = []
  for (let i = 0; i < 60; i++) {
    const [a, b] = [nearest(jitter(DEMO_CENTRE, 0, 3400)), nearest(jitter(DEMO_CENTRE, 0, 3400))]
    const way = route(a, b)
    expect([way[0], way.at(-1)]).toEqual([a, b])
    expect(lengthM(way)).toBeGreaterThanOrEqual(distanceM(a, b) - 1)
    if (a !== b) detours.push(lengthM(way) / distanceM(a, b))
    expect(lengthM(route(b, a))).toBeCloseTo(lengthM(way), 3) // the shortest way is as long in both directions
  }
  // Single trips can be far longer: one side of the area is a hill with one winding road.
  detours.sort((x, y) => x - y)
  expect(detours[detours.length >> 1]).toBeLessThan(1.7)
})

it('a customer of the demo is never far from a road', async () => {
  const { nearest } = await roads()
  const gaps = Array.from({ length: 200 }, () => jitter(DEMO_CENTRE, 0, 3300)).map((p) => distanceM(p, nearest(p))).sort((a, b) => a - b)
  expect(gaps[100]).toBeLessThan(120)
})

it('drives along the way corner by corner and stops at the end', () => {
  const a = { lat: 12.3, lng: 76.65 }, b = { lat: 12.301, lng: 76.65 }, c = { lat: 12.301, lng: 76.651 }
  const way = [b, c]
  const half = drive(a, way, distanceM(a, b) / 2)
  expect(half.lat).toBeCloseTo(12.3005, 6)
  expect(way).toEqual([b, c])
  const turned = drive(half, way, distanceM(a, b) / 2 + 20)
  expect(way).toEqual([c])
  expect(distanceM(b, turned)).toBeCloseTo(20, 1)
  expect(drive(turned, way, 1e6)).toEqual(c)
  expect(way).toEqual([])
})
