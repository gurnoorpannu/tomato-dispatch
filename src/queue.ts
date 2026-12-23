import { Queue } from 'bullmq'
import { config } from './config.ts'

export type DispatchJob = { orderId: string } | { offerId: string }

/** BullMQ manages its own connections from the URL. */
export const connection = { url: config.redisUrl, maxRetriesPerRequest: null }

export const dispatchQueue = new Queue<DispatchJob>('dispatch', {
  // Adding a job must fail fast when Redis is down, or the request that caused it would hang.
  connection: { url: config.redisUrl, maxRetriesPerRequest: 1, enableOfflineQueue: false },
  prefix: config.prefix,
  // Nothing is kept or retried by the queue: the sweeper re-derives lost work from Postgres.
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
})
dispatchQueue.on('error', (err) => console.error('queue error', err.message))

/** A failed enqueue only costs latency, because the sweeper finds the order within a second. */
const quietly = (p: Promise<unknown>) => p.catch((err) => console.error('enqueue failed', err.message))

/**
 * The id drops duplicates while a job for the order is waiting or running. It changes every
 * 2 seconds, because a job whose worker was killed stays "running" for a while and would
 * otherwise block the order. Two jobs for one order are harmless: Postgres lets one offer through.
 */
export const enqueueDispatch = (orderId: string) =>
  quietly(dispatchQueue.add('dispatch', { orderId }, { jobId: `dispatch-${orderId}-${Math.floor(Date.now() / 2000)}` }))
export const enqueueExpiry = (offerId: string, delay: number) =>
  quietly(dispatchQueue.add('expire', { offerId }, { jobId: `expire-${offerId}`, delay }))
