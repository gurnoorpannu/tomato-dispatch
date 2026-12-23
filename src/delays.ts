import type { Actor } from './auth.ts'
import { one, rows } from './db.ts'
import { travelSec } from './geo.ts'
import { viewOrder, type OrderView } from './orders.ts'

export const DELAY_CODES = {
  PAYMENT_PENDING: 'the payment took a while to be confirmed',
  RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant took longer than usual to accept the order',
  KITCHEN_DELAY: 'the food is taking longer to prepare than planned',
  NO_RIDER_AVAILABLE: 'no rider was free near the restaurant',
  RIDERS_NOT_RESPONDING: 'nearby riders did not accept the order in time',
  RIDER_REPLACED: 'the first rider stopped responding, so the order went to another one',
  RIDER_SLOW_TO_PICKUP: 'the rider took longer than expected to collect the order',
  SLOW_TRANSIT: 'the trip to the delivery address is slower than expected',
} as const
export type DelayCode = keyof typeof DELAY_CODES
export type Delay = {
  is_late: boolean
  minutes_late: number
  primary_reason: DelayCode | null
  reasons: { code: DelayCode; extra_minutes: number; explanation: string }[]
}

/**
 * Compares each step with its allowance; the step that lost the most time is the
 * main reason. Plain arithmetic on recorded timestamps, so ops can rely on it.
 */
export function classifyDelay(o: OrderView, offers: { missed: number; distance_m: number | null; lost?: number }, now = Date.now()): Delay {
  const t = (s: string | null) => (s ? Date.parse(s) : null)
  const end = t(o.delivered_at) ?? t(o.cancelled_at) ?? now
  const reasons: Delay['reasons'] = []
  const step = (code: DelayCode, from: string | null, to: string | null, allowedMin: number) => {
    const start = t(from)
    if (start === null) return
    const extra = ((t(to) ?? end) - start) / 60_000 - allowedMin
    if (extra >= 1) reasons.push({ code, extra_minutes: Math.round(extra), explanation: DELAY_CODES[code] })
  }
  const riderTripMin = ((offers.distance_m ?? 2000) * 1.35) / (22 / 3.6) / 60
  step('PAYMENT_PENDING', o.created_at, o.paid_at, 2)
  step('RESTAURANT_SLOW_TO_ACCEPT', o.paid_at, o.accepted_at, 3)
  step('KITCHEN_DELAY', o.accepted_at, o.ready_at, o.prep_minutes)
  step(offers.lost ? 'RIDER_REPLACED' : offers.missed > 0 ? 'RIDERS_NOT_RESPONDING' : 'NO_RIDER_AVAILABLE', o.ready_at, o.assigned_at, 1)
  step('RIDER_SLOW_TO_PICKUP', o.assigned_at, o.picked_up_at, riderTripMin + 3)
  step('SLOW_TRANSIT', o.picked_up_at, o.delivered_at, travelSec(o.restaurant, o.delivery) / 60 + 3)
  reasons.sort((a, b) => b.extra_minutes - a.extra_minutes)

  const arrival = t(o.delivered_at) ?? now + (o.eta?.seconds ?? 0) * 1000
  const lateMin = o.status === 'CANCELLED' ? 0 : (arrival - Date.parse(o.promised_at)) / 60_000
  const late = lateMin >= 1
  return {
    is_late: late, minutes_late: late ? Math.round(lateMin) : 0,
    primary_reason: late ? (reasons[0]?.code ?? null) : null, reasons,
  }
}

export async function analyseDelay(orderId: string, actor?: Actor) {
  const order = await viewOrder(orderId, actor)
  const offers = await one(
    `SELECT count(*) FILTER (WHERE status IN ('EXPIRED','DECLINED')) AS missed,
            max(distance_m) FILTER (WHERE status='ACCEPTED') AS distance_m,
            (SELECT count(*) FROM order_events WHERE order_id=$1 AND type='RIDER_LOST') AS lost FROM offers WHERE order_id=$1`, [orderId])
  return { order, delay: classifyDelay(order, offers) }
}

/** Ops view: the late orders of the last hours, grouped by what caused them. */
export async function delayReport(hours: number, limit = 200) {
  const ids = await rows(
    `SELECT id FROM orders WHERE created_at > now() - make_interval(hours => $1) AND status <> 'CANCELLED'
        AND coalesce(delivered_at, now()) > promised_at - interval '10 minutes' ORDER BY created_at DESC LIMIT $2`, [hours, limit])
  const late: { order_id: string; status: string; minutes_late: number; primary_reason: string }[] = []
  for (let i = 0; i < ids.length; i += 10)
    for (const { order, delay } of await Promise.all(ids.slice(i, i + 10).map((r) => analyseDelay(r.id))))
      if (delay.is_late) late.push({ order_id: order.id, status: order.status, minutes_late: delay.minutes_late, primary_reason: delay.primary_reason ?? 'UNEXPLAINED' })
  const by_reason: Record<string, number> = {}
  for (const l of late) by_reason[l.primary_reason] = (by_reason[l.primary_reason] ?? 0) + 1
  return { hours, checked: ids.length, late_orders: late.length, by_reason, orders: late }
}
