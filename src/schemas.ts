import { z } from 'zod'
import { STATUSES } from './orders.ts'

const lat = z.number().min(-85).max(85) // the limit of the Redis geo index; nobody delivers beyond it
const lng = z.number().min(-180).max(180)
const when = z.string().nullable()
export const Point = z.object({ lat, lng }).meta({ examples: [{ lat: 12.9716, lng: 77.5946 }] })
export const IdParam = z.object({ id: z.string().min(1).max(100) })
export const TrackQuery = z.object({ access_token: z.string().optional().describe('For the browser EventSource, which cannot send an Authorization header') })
export const OfferParams = IdParam.extend({ offerId: z.string().min(1).max(100) })

export const ErrorBody = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional(), request_id: z.string() }),
})

export const RegisterBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), name: z.string().min(1).max(100), email: z.email(), password: z.string().min(8).max(200), lat: lat.optional(), lng: lng.optional() }),
  z.object({ role: z.literal('restaurant'), name: z.string().min(1).max(100), email: z.email(), password: z.string().min(8).max(200), lat, lng, prep_minutes: z.int().min(0).max(180).optional() }),
  z.object({ role: z.literal('rider'), name: z.string().min(1).max(100), email: z.email(), password: z.string().min(8).max(200), capacity: z.int().min(1).max(10).optional() }),
])
export const LoginBody = z.object({ email: z.string().max(300), password: z.string().max(200) })
export const Session = z.object({ id: z.string(), role: z.string(), token: z.string() })

const Item = z.object({
  menu_item_id: z.string().max(100).optional(),
  name: z.string().min(1).max(200).optional(),
  quantity: z.int().min(1).max(100).default(1),
  price: z.number().min(0).max(10_000_000).optional(),
})
export const OrderBody = z.object({
  restaurant_id: z.string().min(1).max(100),
  items: z.array(Item).min(1).max(50),
  delivery: z.object({ lat: lat.optional(), lng: lng.optional(), address: z.string().max(500).optional() }).optional()
    .describe('Defaults to the saved home address of the customer'),
}).meta({ examples: [{ restaurant_id: 'res_...', items: [{ name: 'Masala dosa', quantity: 2, price: 120 }], delivery: { lat: 12.975, lng: 77.6, address: '12 MG Road' } }] })

const Eta = z.object({ seconds: z.number(), minutes: z.number(), arrives_at: z.string() }).nullable()
export const Order = z.object({
  id: z.string(), status: z.enum(STATUSES), total: z.number(), currency: z.string(), payment_status: z.string(),
  customer_id: z.string(), restaurant_id: z.string(), rider_id: z.string().nullable(),
  items: z.array(z.object({ menu_item_id: z.string().optional(), name: z.string(), quantity: z.number(), price: z.number() })),
  restaurant: z.object({ id: z.string(), name: z.string(), lat: z.number(), lng: z.number() }),
  delivery: z.object({ lat: z.number(), lng: z.number(), address: z.string().nullable() }),
  rider: z.object({ id: z.string(), name: z.string(), lat: z.number().nullable(), lng: z.number().nullable(), last_seen: when }).nullable(),
  eta: Eta, prep_minutes: z.number(), promised_at: z.string(), cancel_reason: when, created_at: z.string(),
  paid_at: when, accepted_at: when, ready_at: when, assigned_at: when, picked_up_at: when, delivered_at: when, cancelled_at: when,
})
export const StatusBody = z.object({ status: z.enum(STATUSES), reason: z.string().max(500).optional() })
  .meta({ examples: [{ status: 'ACCEPTED' }] })
export const MenuBody = z.object({
  items: z.array(z.object({ id: z.string().min(1).max(100), name: z.string().min(1).max(200), price: z.number().positive().max(10_000_000) })).max(500),
})

export const Offers = z.object({
  offers: z.array(z.object({
    offer_id: z.string(), order_id: z.string(), distance_m: z.number(), batched: z.boolean(), expires_at: z.string(),
    restaurant: z.object({ name: z.string(), lat: z.number(), lng: z.number() }), drop: z.object({ lat: z.number(), lng: z.number() }),
  })),
})
export const OfferResult = z.object({ offer_id: z.string(), order_id: z.string(), rider_id: z.string(), status: z.string() })

export const EvalBody = z.object({
  riders: z.int().min(0).max(1000).default(0),
  restaurants: z.int().min(0).max(500).default(0),
  customers: z.int().min(0).max(2000).default(0),
  near: Point.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.int().min(1).max(10).default(2),
})
export const AskBody = z.object({ question: z.string().trim().min(1).max(1000), order_id: z.string().max(100).optional() })
  .meta({ examples: [{ question: 'Where is my order?', order_id: 'ord_...' }] })

/** Only for the docs: the webhook route checks the raw bytes itself. */
export const webhookDocs = {
  body: {
    type: 'object', required: ['id', 'type', 'data'],
    properties: {
      id: { type: 'string' }, type: { type: 'string', enum: ['payment.succeeded'] },
      data: { type: 'object', required: ['order_id', 'amount'], properties: { order_id: { type: 'string' }, amount: { type: 'number' } } },
    },
    example: { id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'ord_...', amount: 240 } },
  },
  headers: { type: 'object', required: ['x-signature'], properties: { 'x-signature': { type: 'string', description: 't=<unix seconds>,v1=<hex HMAC>' } } },
}

/** Common spellings of the same field are accepted, then validated against one schema. */
export function normalise(path: string, input: any): any {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Buffer.isBuffer(input)) return input
  const b = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null)) as any // null means not given
  const alias = (o: any, to: string, ...from: string[]) => {
    for (const f of from) if (f in o) { o[to] ??= o[f]; delete o[f] }
  }
  const point = (o: any) => { alias(o, 'lat', 'latitude'); alias(o, 'lng', 'longitude', 'lon', 'long') }
  if (path === '/api/orders') {
    alias(b, 'restaurant_id', 'restaurantId')
    alias(b, 'delivery', 'delivery_location', 'deliveryLocation', 'delivery_address', 'deliveryAddress', 'drop', 'dropoff', 'location', 'customer_location', 'customerLocation', 'address')
    if (typeof b.delivery === 'string') b.delivery = { address: b.delivery }
    point(b)
    if (b.delivery === undefined && b.lat !== undefined) b.delivery = { lat: b.lat, lng: b.lng }
    if (b.delivery && typeof b.delivery === 'object') point((b.delivery = { ...b.delivery }))
    if (Array.isArray(b.items))
      b.items = b.items.map((i: any) => {
        if (typeof i === 'string') return { name: i }
        if (!i || typeof i !== 'object') return i
        const item = { ...i }
        alias(item, 'menu_item_id', 'menuItemId', 'item_id', 'id', 'sku')
        if (typeof item.menu_item_id === 'number') item.menu_item_id = String(item.menu_item_id)
        alias(item, 'quantity', 'qty')
        alias(item, 'price', 'unit_price', 'unitPrice')
        return item
      })
  } else if (path === '/api/orders/:id/status') {
    if (typeof b.status === 'string') b.status = b.status.trim().toUpperCase().replace(/[\s-]+/g, '_').replace('CANCELED', 'CANCELLED')
  } else if (path === '/api/riders/:id/location') {
    if (b.location && typeof b.location === 'object') Object.assign(b, b.location)
    point(b)
  } else if (path === '/api/support/ask') {
    alias(b, 'question', 'message', 'query', 'text')
    alias(b, 'order_id', 'orderId')
  }
  return b
}
