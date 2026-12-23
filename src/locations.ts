import { config } from './config.ts'
import { rows } from './db.ts'
import type { Point } from './geo.ts'
import { keys, redis } from './redis.ts'

/** What a ping needs to know about the orders a rider is carrying. */
export type ActiveOrder = { id: string; status: string; picked: boolean; pickup: Point; drop: Point }

const cutoff = () => Date.now() - config.riderOfflineSec * 1000

/**
 * Record one ping. Overwrites the rider's position, so storage does not grow with
 * ping volume, and it is a single Redis round trip with no Postgres write.
 */
export async function recordPing(riderId: string, p: Point): Promise<ActiveOrder[]> {
  const res = await redis.multi()
    .geoadd(keys.geo, p.lng, p.lat, riderId)
    .zadd(keys.seen, Date.now(), riderId)
    .get(keys.active(riderId))
    .exec()
  const failed = res?.find(([err]) => err)
  if (!res || failed) throw failed?.[0] ?? new Error('ping was not stored')
  const cached = res[2][1] as string | null
  return cached ? JSON.parse(cached) : refreshActive(riderId)
}

export async function activeOrders(riderId: string): Promise<ActiveOrder[]> {
  return (await rows(
    `SELECT o.id, o.status, o.drop_lat, o.drop_lng, r.lat, r.lng
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.rider_id = $1 AND o.status IN ('READY','PICKED_UP') ORDER BY o.assigned_at`, [riderId]))
    .map((o): ActiveOrder => ({
      id: o.id, status: o.status, picked: o.status === 'PICKED_UP',
      pickup: { lat: o.lat, lng: o.lng }, drop: { lat: o.drop_lat, lng: o.drop_lng },
    }))
}
/** Rebuild the cached list after an assignment or status change. Short TTL bounds staleness. */
export async function refreshActive(riderId: string) {
  const list = await activeOrders(riderId)
  await redis.set(keys.active(riderId), JSON.stringify(list), 'EX', 20)
  return list
}

export async function seedPositions(riders: ({ id: string } & Point)[]) {
  if (!riders.length) return
  const now = Date.now()
  const p = redis.multi()
  for (const r of riders) p.geoadd(keys.geo, r.lng, r.lat, r.id).zadd(keys.seen, now, r.id)
  await p.exec()
}

export type RiderPosition = Point & { last_seen: string; online: boolean }
export async function positionOf(riderId: string): Promise<RiderPosition | null> {
  const [pos, seen] = await Promise.all([redis.geopos(keys.geo, riderId), redis.zscore(keys.seen, riderId)])
  const at = pos[0]
  if (!at || !seen) return null
  return {
    lat: Number(Number(at[1]).toFixed(6)), lng: Number(Number(at[0]).toFixed(6)),
    last_seen: new Date(Number(seen)).toISOString(), online: Number(seen) >= cutoff(),
  }
}

/** Online riders around a point, nearest first. Silence is checked here, not left to the cleanup. */
export async function nearestOnline(p: Point, radiusM: number, limit = 200) {
  // Riders who left stay in the index for a while. When they crowd out the ones who are online, look at more.
  for (let count = limit; ; count *= 5) {
    const hits = (await redis.geosearch(
      keys.geo, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST',
    )) as [string, string][]
    if (!hits.length) return []
    const seen = await redis.zmscore(keys.seen, ...hits.map((h) => h[0]))
    const min = cutoff()
    const online = hits
      .map(([id, d], i) => ({ id, distance_m: Math.round(Number(d)), seen: Number(seen[i] ?? 0) }))
      .filter((r) => r.seen >= min)
    if (online.length >= limit || hits.length < count) return online.slice(0, limit)
  }
}

/** Which of these riders count as offline right now. */
export async function silentAmong(riderIds: string[]) {
  if (!riderIds.length) return new Set<string>()
  const seen = await redis.zmscore(keys.seen, ...riderIds)
  const min = cutoff()
  return new Set(riderIds.filter((_, i) => Number(seen[i] ?? 0) < min))
}

export async function allOnline() {
  const ids = await redis.zrangebyscore(keys.seen, cutoff(), '+inf')
  if (!ids.length) return []
  const pos = await redis.geopos(keys.geo, ...ids)
  return ids.flatMap((id, i) => (pos[i] ? [{ id, lat: Number(pos[i]![1]), lng: Number(pos[i]![0]) }] : []))
}

// One atomic script: a ping that lands mid-cleanup must not be deleted.
const REAP = `
local gone = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', '(' .. ARGV[1], 'LIMIT', 0, 500)
if #gone > 0 then
  redis.call('ZREM', KEYS[1], unpack(gone))
  redis.call('ZREM', KEYS[2], unpack(gone))
end
return #gone`
/** Keep long-gone riders out of the geo index. They stopped receiving offers well before this. */
export const reapSilentRiders = () =>
  redis.eval(REAP, 2, keys.geo, keys.seen, Date.now() - 10 * config.riderOfflineSec * 1000) as Promise<number>
