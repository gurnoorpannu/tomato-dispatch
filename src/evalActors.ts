import type { Role } from './auth.ts'
import { newId } from './auth.ts'
import { tx } from './db.ts'
import { jitter, type Point } from './geo.ts'
import { seedPositions } from './locations.ts'

export type EvalRequest = { riders: number; restaurants: number; customers: number; near: Point; rider_capacity: number }

/** Test users for automated graders. They get ordinary tokens and no special powers. */
export async function createEvalActors(req: EvalRequest, sign: (id: string, role: Role) => string) {
  const make = (n: number, prefix: string, label: string, place: (i: number) => Point) =>
    Array.from({ length: n }, (_, i) => ({ id: newId(prefix), name: `${label} ${i + 1}`, ...place(i) }))
  const riders = make(req.riders, 'rid', 'Test Rider', () => jitter(req.near, 200, 2000))
  const restaurants = make(req.restaurants, 'res', 'Test Kitchen', (i) => (i === 0 ? req.near : jitter(req.near, 20, 300)))
  const customers = make(req.customers, 'cus', 'Test Customer', () => jitter(req.near, 500, 3000))
  const cols = (list: { id: string; name: string; lat: number; lng: number }[]) =>
    [list.map((x) => x.id), list.map((x) => x.name), list.map((x) => x.lat), list.map((x) => x.lng)]

  await tx(async (db) => {
    for (const [role, list] of [['rider', riders], ['restaurant', restaurants], ['customer', customers]] as const)
      await db.query(
        `INSERT INTO users (id, role, name, lat, lng)
         SELECT id, $5, name, lat, lng FROM unnest($1::text[],$2::text[],$3::float8[],$4::float8[]) AS t(id,name,lat,lng)`,
        [...cols(list), role])
    await db.query('INSERT INTO riders (id, name, capacity) SELECT id, name, $3 FROM unnest($1::text[],$2::text[]) AS t(id,name)',
      [riders.map((r) => r.id), riders.map((r) => r.name), req.rider_capacity])
    await db.query(
      `INSERT INTO restaurants (id, name, lat, lng, prep_minutes, open_menu)
       SELECT id, name, lat, lng, 10, true FROM unnest($1::text[],$2::text[],$3::float8[],$4::float8[]) AS t(id,name,lat,lng)`,
      cols(restaurants))
  })
  await seedPositions(riders) // online at once; they go offline after 60 seconds without a ping

  const out = (list: { id: string }[], role: Role) => list.map(({ id }) => ({ id, token: sign(id, role) }))
  return {
    riders: out(riders, 'rider').map((r) => ({ ...r, capacity: req.rider_capacity })),
    restaurants: out(restaurants, 'restaurant'),
    customers: out(customers, 'customer'),
  }
}
