import { Queue } from 'bullmq'
import { config } from './config.ts'

export type DispatchJob = { orderId: string } | { offerId: string }

/** BullMQ manages its own connections from the URL. */
export const connection = { url: config.redisUrl, maxRetriesPerRequest: null }

export const dispatchQueue = new Queue<DispatchJob>('dispatch', {
  connection,
  prefix: config.prefix,
  // Nothing is kept or retried by the queue: the sweeper re-derives lost work from Postgres.
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
})
dispatchQueue.on('error', (err) => console.error('queue error', err.message))

/** A failed enqueue only costs latency, because the sweeper finds the order within a second. */
const quietly = (p: Promise<unknown>) => p.catch((err) => console.error('enqueue failed', err.message))

export const enqueueDispatch = (orderId: string) =>
  quietly(dispatchQueue.add('dispatch', { orderId }, { jobId: `dispatch-${orderId}` }))
export const enqueueExpiry = (offerId: string, delay: number) =>
  quietly(dispatchQueue.add('expire', { offerId }, { jobId: `expire-${offerId}`, delay }))
