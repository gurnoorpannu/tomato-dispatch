// Every test file gets its own database and Redis namespace, so files can run in parallel.
import pg from 'pg'

const base = process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/postgres'
const name = `tomato_test_${process.env.VITEST_POOL_ID ?? '1'}`
const admin = new pg.Client({ connectionString: base })
await admin.connect()
await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
await admin.query(`CREATE DATABASE ${name}`)
await admin.end()

const url = new URL(base)
url.pathname = `/${name}`
Object.assign(process.env, {
  DATABASE_URL: url.toString(), REDIS_PREFIX: `test-${process.pid}-${Date.now()}`, DB_POOL: '15',
  OFFER_TTL_SECONDS: '2', REOFFER_COOLDOWN_SECONDS: '1', SWEEP_MS: '200', EVAL_HOOKS: 'true',
  RIDER_OFFLINE_SECONDS: '4', RIDER_STALE_SECONDS: '2', RIDER_LOST_SECONDS: '1', LOGIN_LIMIT_PER_MINUTE: '20',
  ADMIN_EMAIL: 'ops@tomato.test', ADMIN_PASSWORD: 'test-only-admin',
})
delete process.env.LLM_API_KEY
