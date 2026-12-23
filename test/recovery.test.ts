import { Worker } from 'bullmq'
import { afterAll, expect, it } from 'vitest'
import { config } from '../src/config.ts'
import { startWorker } from '../src/dispatch.ts'
import { connection } from '../src/queue.ts'
import { actors, offerFor, readyOrder, useApp } from './helpers.ts'

useApp({ worker: false })
let stop: (() => Promise<void>) | undefined
afterAll(async () => { await stop?.() })

it('an order whose job died with its worker is offered within seconds', async () => {
  const { riders: [d], restaurants: [r], customers: [c] } = await actors({ riders: 1 })
  const o = await readyOrder(c, r)
  // Take the job and never finish it, as a killed process would.
  const dead = new Worker('dispatch', null, { connection, prefix: config.prefix })
  const job = await dead.getNextJob('dead-worker')
  expect(job?.data).toEqual({ orderId: o.id })
  await dead.close(true)

  stop = startWorker()
  await offerFor(d, o.id, 3500) // before the rider counts as offline in tests
})
