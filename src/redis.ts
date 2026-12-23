import { Redis } from 'ioredis'
import { config } from './config.ts'

const k = (s: string) => `${config.prefix}:${s}`
export const keys = {
  geo: k('riders:geo'),
  seen: k('riders:seen'),
  demo: k('demo'),
  active: (riderId: string) => k(`rider:${riderId}:active`),
  channel: (orderId: string) => k(`order:${orderId}`),
}

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 })
/** Subscriptions need their own connection. */
export const subscriber = new Redis(config.redisUrl, { maxRetriesPerRequest: null })
for (const c of [redis, subscriber]) c.on('error', (err: Error) => console.error('redis error', err.message))
