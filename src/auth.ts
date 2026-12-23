import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type {} from '@fastify/jwt'
import type { FastifyRequest } from 'fastify'
import { config } from './config.ts'
import { one, tx } from './db.ts'
import { conflict, forbidden, unauthorized } from './errors.ts'

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin'
export type Actor = { id: string; role: Role }

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; role: Role }
    user: { sub: string; role: Role }
  }
}

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>

export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 32)).toString('hex')}`
}
export async function checkPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(':')
  return timingSafeEqual(await scryptAsync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'))
}

export const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`

/** Verifies the token when there is one. Runs before the rate limiter, which counts per actor. */
export async function identify(req: FastifyRequest) {
  const fromUrl = (req.query as { access_token?: unknown } | undefined)?.access_token
  if (!req.headers.authorization && typeof fromUrl === 'string' && req.routeOptions.url === '/api/orders/:id/track')
    req.headers.authorization = `Bearer ${fromUrl}` // only here, because URLs end up in logs
  if (!req.headers.authorization) return
  try {
    await req.jwtVerify()
  } catch {
    throw unauthorized('Token is invalid or expired')
  }
}
export function actorOf(req: FastifyRequest): Actor {
  if (!req.user) throw unauthorized()
  return { id: req.user.sub, role: req.user.role }
}
export function requireRole(req: FastifyRequest, ...allowed: Role[]): Actor {
  const actor = actorOf(req)
  if (!allowed.includes(actor.role)) throw forbidden(`This needs role: ${allowed.join(' or ')}`)
  return actor
}

export type Registration = {
  role: Exclude<Role, 'admin'>; name: string; email: string; password: string
  lat?: number; lng?: number; capacity?: number; prep_minutes?: number
}
export async function register(r: Registration): Promise<Actor> {
  const id = newId(r.role === 'customer' ? 'cus' : r.role === 'restaurant' ? 'res' : 'rid')
  const hash = await hashPassword(r.password)
  await tx(async (db) => {
    const made = await one(
      `INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,lower($4),$5,$6,$7)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [id, r.role, r.name, r.email, hash, r.lat ?? null, r.lng ?? null], db)
    if (!made) throw conflict('EMAIL_TAKEN', 'An account with this email already exists')
    if (r.role === 'restaurant')
      await db.query('INSERT INTO restaurants (id, name, lat, lng, prep_minutes) VALUES ($1,$2,$3,$4,$5)',
        [id, r.name, r.lat, r.lng, r.prep_minutes ?? 15])
    if (r.role === 'rider')
      await db.query('INSERT INTO riders (id, name, capacity) VALUES ($1,$2,$3)', [id, r.name, r.capacity ?? 2])
  })
  return { id, role: r.role }
}

// Compared against when the email is unknown, so both failures take the same time.
const decoy = hashPassword(randomUUID())
export async function login(email: string, password: string): Promise<Actor> {
  const user = await one('SELECT id, role, password_hash FROM users WHERE email = lower($1)', [email])
  const ok = await checkPassword(password, user?.password_hash ?? (await decoy))
  if (!user?.password_hash || !ok) throw unauthorized('Email or password is wrong', 'BAD_CREDENTIALS')
  return { id: user.id, role: user.role }
}

/** Admins cannot self-register; the only one comes from the environment. */
export async function ensureAdmin() {
  if (!config.adminEmail || !config.adminPassword) return
  await one(
    `INSERT INTO users (id, role, name, email, password_hash) VALUES ($1,'admin','Ops admin',lower($2),$3)
     ON CONFLICT (email) DO UPDATE SET password_hash = excluded.password_hash WHERE users.role = 'admin'`,
    [newId('adm'), config.adminEmail, await hashPassword(config.adminPassword)])
}
