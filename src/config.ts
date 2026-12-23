const num = (name: string, fallback: number) => {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${raw}"`)
  return n
}
const flag = (name: string, fallback: boolean) => {
  const raw = process.env[name]
  return raw === undefined || raw === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())
}
const production = process.env.NODE_ENV === 'production'

function jwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET
  if (production) throw new Error('JWT_SECRET is required in production')
  return 'dev-only-secret-change-me'
}

export const config = {
  production,
  port: num('PORT', 3000),
  host: process.env.HOST ?? '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://localhost:5432/tomato',
  dbPool: num('DB_POOL', 25),
  redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  /** Separates environments that share one Redis (tests, staging). */
  prefix: process.env.REDIS_PREFIX ?? 'tomato',
  /** "all" runs API and worker together; "api" or "worker" splits them. */
  role: (process.env.ROLE ?? 'all') as 'all' | 'api' | 'worker',
  jwtSecret: jwtSecret(),
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSec: num('WEBHOOK_TOLERANCE_SECONDS', 300),
  evalHooks: flag('EVAL_HOOKS', !production),
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,

  offerTtlSec: num('OFFER_TTL_SECONDS', 30),
  riderOfflineSec: num('RIDER_OFFLINE_SECONDS', 60),
  /** After this much silence a rider is asked only if no rider with a fresh position can take the order. */
  riderStaleSec: num('RIDER_STALE_SECONDS', 20),
  /** An assigned rider this long offline loses an order they have not picked up, if someone else can take it. */
  riderLostSec: num('RIDER_LOST_SECONDS', 240),
  radiusM: num('DISPATCH_RADIUS_KM', 5) * 1000,
  surgeRadiusM: num('SURGE_RADIUS_KM', 8) * 1000,
  dispatchConcurrency: num('DISPATCH_CONCURRENCY', 15),
  sweepMs: num('SWEEP_MS', 1000),
  /** A rider who let an offer lapse is not asked about the same order again for this long. */
  reofferCooldownSec: num('REOFFER_COOLDOWN_SECONDS', 15),

  rateLimitPerMin: num('RATE_LIMIT_PER_MINUTE', 1200),
  loginLimitPerMin: num('LOGIN_LIMIT_PER_MINUTE', 30),
  supportLimitPerMin: num('SUPPORT_LIMIT_PER_MINUTE', 30),

  llm: {
    baseUrl: (process.env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
    apiKey: process.env.LLM_API_KEY,
    model: process.env.LLM_MODEL ?? 'openai/gpt-oss-20b',
    timeoutMs: num('LLM_TIMEOUT_MS', 8000),
  },
}
