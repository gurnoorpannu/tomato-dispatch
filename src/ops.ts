import { one, rows } from './db.ts'
import { allOnline } from './locations.ts'

/** Recounts the two promises from raw rows instead of trusting the constraints that enforce them. */
export async function invariants() {
  const r = await one(`
    SELECT
      (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING count(DISTINCT rider_id) > 1) x) AS orders_with_two_riders,
      (SELECT count(*) FROM (
         SELECT d.id FROM riders d JOIN orders o ON o.rider_id=d.id AND o.status IN ('READY','PICKED_UP')
          GROUP BY d.id, d.capacity HAVING count(*) > d.capacity) x) AS riders_over_capacity,
      (SELECT count(*) FROM riders d WHERE d.load <>
         (SELECT count(*) FROM orders o WHERE o.rider_id=d.id AND o.status IN ('READY','PICKED_UP'))
       + (SELECT count(*) FROM offers f WHERE f.rider_id=d.id AND f.status='PENDING')) AS riders_with_wrong_load`)
  return { ok: Object.values(r).every((n) => n === 0), ...r } as
    { ok: boolean; orders_with_two_riders: number; riders_over_capacity: number; riders_with_wrong_load: number }
}

export async function stats() {
  const [counts, online, check, speed] = await Promise.all([
    rows('SELECT status, count(*) AS n FROM orders GROUP BY status'),
    allOnline(),
    invariants(),
    one(`SELECT round((percentile_cont(0.5) WITHIN GROUP (ORDER BY s))::numeric, 2) AS p50,
                round((percentile_cont(0.95) WITHIN GROUP (ORDER BY s))::numeric, 2) AS p95
           FROM (SELECT extract(epoch FROM min(f.created_at) - o.ready_at) AS s FROM orders o JOIN offers f ON f.order_id=o.id
                  WHERE o.ready_at > now() - interval '1 hour' GROUP BY o.id) x`),
  ])
  return {
    orders: Object.fromEntries(counts.map((c) => [c.status, c.n])) as Record<string, number>,
    riders_online: online.length,
    seconds_to_first_offer: { p50: speed?.p50 ?? null, p95: speed?.p95 ?? null },
    invariants: check,
  }
}
