import { buildApp } from './app.ts'
import { ensureAdmin } from './auth.ts'
import { config } from './config.ts'
import { migrate, pool } from './db.ts'
import { startWorker } from './dispatch.ts'
import { dispatchQueue } from './queue.ts'
import { redis, subscriber } from './redis.ts'
import { closeStreams } from './sse.ts'

await migrate()
await ensureAdmin()

const stopWorker = config.role === 'api' ? null : startWorker()
const app = config.role === 'worker' ? null : await buildApp()
if (app) await app.listen({ port: config.port, host: config.host })
console.log(`tomato-dispatch role=${config.role} port=${app ? config.port : '-'} eval_hooks=${config.evalHooks} model=${config.llm.apiKey ? config.llm.model : 'off (templates)'}`)

let stopping = false
async function stop(signal: string) {
  if (stopping) return
  stopping = true
  console.log(`${signal}: finishing work in progress`)
  setTimeout(() => process.exit(1), 10_000).unref()
  closeStreams()
  await app?.close()
  await stopWorker?.()
  await dispatchQueue.close()
  await Promise.allSettled([redis.quit(), subscriber.quit(), pool.end()])
  process.exit(0)
}
process.on('SIGTERM', () => stop('SIGTERM'))
process.on('SIGINT', () => stop('SIGINT'))
