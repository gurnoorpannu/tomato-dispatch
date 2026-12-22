import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { config } from './config.ts'

pg.types.setTypeParser(1700, Number) // numeric
pg.types.setTypeParser(20, Number) // int8

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.dbPool })
pool.on('error', (err) => console.error('idle postgres client error', err.message))

export type Db = Pick<pg.PoolClient, 'query'>

export async function rows<T = any>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T[]> {
  return (await db.query(sql, params)).rows as T[]
}
export async function one<T = any>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T | undefined> {
  return (await rows<T>(sql, params, db))[0]
}

export async function tx<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK').catch((e) => { broken = e })
    throw err
  } finally {
    client.release(broken)
  }
}

export async function migrate() {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
  await tx(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(727001)') // two instances booting together
    await db.query(sql)
  })
}
