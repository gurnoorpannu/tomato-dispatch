import { rows } from './db.ts'
import { demoState, demoWays } from './demo.ts'
import type { Point } from './geo.ts'
import { allOnline } from './locations.ts'
import { stats } from './ops.ts'
import { DEMO_CENTRE } from './roads.ts'

/** Many viewers share one computation; a failure is not remembered. */
function cached<T>(ms: number, fn: () => Promise<T>) {
  let value: Promise<T> | null = null
  let until = 0
  return () => {
    if (!value || Date.now() > until) {
      until = Date.now() + ms
      value = fn()
      value.catch(() => { value = null })
    }
    return value
  }
}
const totals = cached(3000, stats)

/** Public page, so nothing here identifies a person: short ids, no names, no addresses. */
const short = (id: string | null) => (id ? id.slice(-4) : null)
const AREA = 0.25 // degrees, about 27 km
const inside = (p: Point, c: Point) => Math.abs(p.lat - c.lat) < AREA && Math.abs(p.lng - c.lng) < AREA

/** Show the busiest place: a map of the whole country would show nothing. */
function busiest(points: (Point & { weight: number })[]): Point | null {
  const cells = new Map<string, { weight: number; at: Point }>()
  for (const p of points) {
    const key = `${Math.round(p.lat / AREA)},${Math.round(p.lng / AREA)}`
    const cell = cells.get(key) ?? { weight: 0, at: p }
    cell.weight += p.weight
    cells.set(key, cell)
  }
  return [...cells.values()].sort((a, b) => b.weight - a.weight)[0]?.at ?? null
}

type Skipped = { rider_id: string; distance_m: number; verdict: string }
function feedLine(e: any) {
  const line = { id: e.id, at: e.at.toISOString(), type: e.type, order: short(e.order_id), rider: short(e.data.rider_id ?? null) as string | null, distance_m: null as number | null, nearer_full: 0 }
  if (e.type === 'OFFERED') {
    line.distance_m = e.data.distance_m
    line.nearer_full = ((e.candidates ?? []) as Skipped[]).filter((c) => c.verdict === 'at_capacity' && c.distance_m < e.data.distance_m).length
  }
  return line
}

export const live = cached(900, async () => {
  const [online, orders, events, all, demo, ways] = await Promise.all([
    allOnline(),
    rows(`SELECT o.id, o.status, o.rider_id, o.drop_lat, o.drop_lng, o.restaurant_id, r.lat, r.lng
            FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
           WHERE o.status NOT IN ('DELIVERED','CANCELLED') AND o.created_at > now() - interval '15 minutes'
           ORDER BY o.created_at DESC LIMIT 1000`),
    rows(`SELECT e.id, e.at, e.type, e.order_id, d.candidates, r.lat, r.lng,
                 CASE WHEN e.data ? 'rider_id' THEN e.data ELSE jsonb_build_object('rider_id', o.rider_id) END AS data
            FROM (SELECT * FROM order_events ORDER BY id DESC LIMIT 400) e
            JOIN orders o ON o.id=e.order_id JOIN restaurants r ON r.id=o.restaurant_id
            LEFT JOIN LATERAL (SELECT candidates FROM dispatch_decisions d
                                WHERE e.type='OFFERED' AND d.order_id=e.order_id AND d.rider_id=e.data->>'rider_id' AND d.outcome='OFFERED'
                                ORDER BY d.id DESC LIMIT 1) d ON true
           WHERE e.type IN ('OFFERED','ASSIGNED','OFFER_EXPIRED','OFFER_DECLINED','PICKED_UP','DELIVERED','CANCELLED')
             AND e.at > now() - interval '15 minutes'
           ORDER BY e.id DESC LIMIT 200`),
    totals(),
    demoState(),
    demoWays(),
  ])
  const centre = demo.running ? DEMO_CENTRE : busiest([
    ...orders.map((o) => ({ lat: o.lat, lng: o.lng, weight: 5 })), ...online.map((r) => ({ ...r, weight: 1 }))])
  const near = <T extends Point>(list: T[]) => (centre ? list.filter((p) => inside(p, centre)) : [])

  const riders = near(online).slice(0, 400)
  const loads = new Map((await rows('SELECT id, load, capacity FROM riders WHERE id = ANY($1)', [riders.map((r) => r.id)])).map((r) => [r.id, r]))
  const carrying = new Set(orders.filter((o) => o.rider_id).map((o) => o.rider_id))
  // An order whose rider has gone offline is a leftover of a test that stopped halfway.
  const here = new Set(online.map((r) => r.id))
  const shown = near(orders as (Point & Record<string, any>)[]).filter((o) => !o.rider_id || here.has(o.rider_id)).slice(0, 400)
  return {
    at: new Date().toISOString(),
    area: centre,
    demo,
    riders: riders.map((r) => ({
      id: short(r.id), lat: r.lat, lng: r.lng, busy: carrying.has(r.id), load: loads.get(r.id)?.load ?? 0, capacity: loads.get(r.id)?.capacity ?? 0,
      way: ways.get(r.id) ?? null, // only demo riders tell which streets they take
    })),
    orders: shown.map((o) => ({
      id: short(o.id), status: o.status, rider: short(o.rider_id), restaurant: short(o.restaurant_id),
      pickup: { lat: o.lat, lng: o.lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
    })),
    feed: near(events as (Point & Record<string, any>)[]).slice(0, 30).map(feedLine),
    totals: all,
  }
})
