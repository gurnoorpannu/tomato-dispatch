import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { config } from './config.ts'
import { one, tx } from './db.ts'
import { AppError, badRequest, conflict, notFound, unauthorized } from './errors.ts'
import { announce, logEvent } from './orders.ts'

export function sign(rawBody: string | Buffer, t: number, secret = config.webhookSecret) {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex')
}

/** Checks the exact bytes that were sent, before any JSON is parsed. */
export function verifySignature(rawBody: Buffer, header: unknown, nowSec = Date.now() / 1000) {
  if (typeof header !== 'string') throw unauthorized('X-Signature header is missing', 'INVALID_SIGNATURE')
  const parts = header.split(',').map((p) => p.trim().split('='))
  const t = parts.find(([k]) => k === 't')?.[1]
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '')
  if (!t || !/^\d{1,12}$/.test(t) || !signatures.length)
    throw unauthorized('X-Signature must look like t=<unix seconds>,v1=<hex>', 'INVALID_SIGNATURE')
  const expected = Buffer.from(createHmac('sha256', config.webhookSecret).update(`${t}.`).update(rawBody).digest('hex'))
  const ok = signatures.some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), expected))
  if (!ok) throw unauthorized('Signature does not match', 'INVALID_SIGNATURE')
  // The timestamp is part of what is signed, so an old capture cannot be given a new time.
  if (Math.abs(nowSec - Number(t)) > config.webhookToleranceSec)
    throw unauthorized('Signature timestamp is too old or in the future', 'STALE_SIGNATURE')
}

const Event = z.object({ id: z.string().min(1).max(200), type: z.string().min(1).max(100), data: z.looseObject({}) })
const Payment = z.object({ order_id: z.string(), amount: z.number().positive() })

export async function handleWebhook(raw: Buffer, signature: unknown) {
  verifySignature(raw, signature)
  let json: unknown
  try { json = JSON.parse(raw.toString('utf8')) } catch { throw badRequest('INVALID_JSON', 'Body is not valid JSON') }
  const parsed = Event.safeParse(json)
  if (!parsed.success) throw badRequest('VALIDATION_ERROR', 'Not a payment event', parsed.error.issues)
  const event = parsed.data
  const hash = createHash('sha256').update(raw).digest('hex')

  let pay: z.infer<typeof Payment> | null = null
  if (event.type === 'payment.succeeded') {
    const p = Payment.safeParse(event.data)
    if (!p.success) throw badRequest('VALIDATION_ERROR', 'data needs order_id and a positive amount', p.error.issues)
    pay = p.data
  }

  const outcome = await tx(async (db) => {
    const order = pay && await one('SELECT id, status, total, payment_status FROM orders WHERE id=$1 FOR UPDATE', [pay.order_id], db)
    if (pay && !order) throw notFound('Order')
    const result = !order ? 'ignored'
      : order.payment_status !== 'PENDING' ? 'already_paid'
      : order.status === 'CANCELLED' ? 'refund_pending' : 'paid'
    // Claiming the event id and changing the order commit together: both happen or neither does.
    const claimed = await one(
      `INSERT INTO payment_events (id, type, order_id, amount, payload_hash, outcome) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [event.id, event.type, pay?.order_id ?? null, pay?.amount ?? null, hash, result], db)
    if (!claimed) {
      const first = await one('SELECT payload_hash FROM payment_events WHERE id=$1', [event.id], db)
      if (first.payload_hash !== hash) throw conflict('EVENT_ID_REUSED', 'This event id was already used with different content')
      return 'duplicate'
    }
    if (order && pay && (result === 'paid' || result === 'refund_pending')) {
      if (Math.round(pay.amount * 100) !== Math.round(order.total * 100))
        throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not equal the order total', { expected: order.total, received: pay.amount })
      await db.query('UPDATE orders SET payment_status=$2, paid_at=clock_timestamp() WHERE id=$1',
        [order.id, result === 'paid' ? 'PAID' : 'REFUND_PENDING'])
      await logEvent(db, order.id, 'PAYMENT_SUCCEEDED', null, { event_id: event.id, amount: pay.amount })
    }
    return result
  })
  if (pay && (outcome === 'paid' || outcome === 'refund_pending')) await announce(pay.order_id)
  return { received: true, outcome }
}
