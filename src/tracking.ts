import type { ActiveOrder } from './locations.ts'
import { routeEtas, type Point } from './geo.ts'
import { etaView, viewOrder } from './orders.ts'
import { keys, redis, subscriber } from './redis.ts'

type Listener = (message: string) => void
const listeners = new Map<string, Set<Listener>>()
subscriber.on('message', (channel: string, message: string) => listeners.get(channel)?.forEach((fn) => fn(message)))

/** Redis pub/sub, so a customer on one instance sees pings that arrived at another. */
export async function follow(orderId: string, fn: Listener): Promise<() => void> {
  const channel = keys.channel(orderId)
  let set = listeners.get(channel)
  if (!set) listeners.set(channel, (set = new Set()))
  set.add(fn)
  await subscriber.subscribe(channel) // repeat subscriptions are harmless
  return () => {
    set.delete(fn)
    if (set.size || listeners.get(channel) !== set) return
    listeners.delete(channel)
    subscriber.unsubscribe(channel).catch(() => {})
  }
}

/** Every message carries the full picture, so a client that missed one is never wrong for long. */
export async function snapshot(orderId: string, type: 'snapshot' | 'status') {
  const o = await viewOrder(orderId)
  return {
    type, order_id: o.id, status: o.status, rider: o.rider && { id: o.rider.id, lat: o.rider.lat, lng: o.rider.lng },
    eta: o.eta, eta_minutes: o.eta?.minutes ?? null, at: new Date().toISOString(),
  }
}
export async function publishOrder(orderId: string) {
  await redis.publish(keys.channel(orderId), JSON.stringify(await snapshot(orderId, 'status')))
}

/** Runs on every ping of a rider with orders. Uses only what the ping already loaded. */
export async function publishLocation(riderId: string, p: Point, active: ActiveOrder[]) {
  if (!active.length) return
  const etas = routeEtas(p, active)
  const pipe = redis.pipeline()
  for (const o of active) {
    const eta = etaView(etas.get(o.id) ?? null)
    pipe.publish(keys.channel(o.id), JSON.stringify({
      type: 'location', order_id: o.id, status: o.status, rider: { id: riderId, ...p },
      eta, eta_minutes: eta?.minutes ?? null, at: new Date().toISOString(),
    }))
  }
  await pipe.exec()
}
