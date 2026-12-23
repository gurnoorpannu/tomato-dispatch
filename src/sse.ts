import type { FastifyReply, FastifyRequest } from 'fastify'
import { STATUSES } from './orders.ts'
import { follow, snapshot } from './tracking.ts'

const open = new Set<() => void>()
export const closeStreams = () => open.forEach((close) => close())
const isFinal = (status: string) => status === 'DELIVERED' || status === 'CANCELLED'

export async function streamOrder(req: FastifyRequest, reply: FastifyReply, orderId: string) {
  const res = reply.raw
  let held: string[] | null = [] // updates that arrive before the first snapshot is out
  let closed = false
  let reached = 0 // furthest status sent; updates can overtake each other, an order never goes back
  let stop = () => {}

  const close = () => {
    if (closed) return
    closed = true
    clearInterval(beat)
    open.delete(close)
    stop()
    res.end()
  }
  const send = (message: string) => {
    if (closed) return
    if (held) return void held.push(message)
    if (res.writableLength > 512_000) return void res.destroy() // reader is stuck
    const { status } = JSON.parse(message)
    const at = STATUSES.indexOf(status)
    if (at < reached) return
    reached = at
    res.write(`data: ${message}\n\n`)
    if (isFinal(status)) close()
  }
  // Subscribe first, then read: an update in between is held, not lost.
  stop = await follow(orderId, send)
  const beat = setInterval(() => { if (!closed) res.write(': keep-alive\n\n') }, 15_000)
  open.add(close)
  res.on('close', close)
  if (req.raw.destroyed && !res.writable) return close()

  let first: string
  try {
    first = JSON.stringify(await snapshot(orderId, 'snapshot'))
  } catch (err) {
    clearInterval(beat); open.delete(close); stop(); closed = true
    throw err
  }
  reply.hijack()
  res.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string>),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write('retry: 2000\n\n')
  const queued = held
  held = null
  send(first)
  queued.forEach(send)
}
