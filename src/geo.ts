export type Point = { lat: number; lng: number }

const ROAD_FACTOR = 1.35 // streets are longer than the straight line
const SPEED_MPS = 22 / 3.6 // city two-wheeler average, stops included
export const PICKUP_SEC = 90
export const HANDOVER_SEC = 60
/** Assumed time for a rider to reach the restaurant while nobody is assigned yet. */
export const FIND_RIDER_SEC = 300

export function distanceM(a: Point, b: Point) {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad
  const dLng = (b.lng - a.lng) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)))
}
export const travelSec = (a: Point, b: Point) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_MPS

export type Stop = { id: string; picked: boolean; pickup: Point; drop: Point }

/**
 * Seconds until each order reaches its customer, following one rider through all
 * their stops, always going to the nearest stop that is possible next. With two
 * batched orders the second customer's ETA therefore includes the first drop.
 */
export function routeEtas(rider: Point, orders: Stop[]): Map<string, number> {
  const etas = new Map<string, number>()
  const left = orders.map((o) => ({ ...o }))
  let at = rider
  let clock = 0
  while (left.length) {
    let best = 0
    let bestSec = Infinity
    left.forEach((o, i) => {
      const sec = travelSec(at, o.picked ? o.drop : o.pickup)
      // Collect everything before starting to deliver: that is what makes batching work.
      const cost = sec + (o.picked && left.some((x) => !x.picked) ? 1e6 : 0)
      if (cost < bestSec) { best = i; bestSec = cost }
    })
    const next = left[best]
    const target = next.picked ? next.drop : next.pickup
    clock += travelSec(at, target)
    at = target
    if (next.picked) {
      clock += HANDOVER_SEC
      etas.set(next.id, Math.round(clock))
      left.splice(best, 1)
    } else {
      clock += PICKUP_SEC
      next.picked = true
    }
  }
  return etas
}

/** Before a rider is assigned: food still to cook, a rider to find, then the trip. */
export function unassignedEtaSec(prepLeftSec: number, pickup: Point, drop: Point) {
  return Math.round(Math.max(0, prepLeftSec) + FIND_RIDER_SEC + PICKUP_SEC + travelSec(pickup, drop) + HANDOVER_SEC)
}

export function jitter(p: Point, minM: number, maxM: number): Point {
  const r = minM + Math.random() * (maxM - minM)
  const angle = Math.random() * 2 * Math.PI
  return {
    lat: p.lat + (r * Math.cos(angle)) / 111320,
    lng: p.lng + (r * Math.sin(angle)) / (111320 * Math.cos((p.lat * Math.PI) / 180)),
  }
}
