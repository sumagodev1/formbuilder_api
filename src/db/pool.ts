import { Pool, types, type PoolClient, type QueryResultRow } from 'pg';
import { env } from '../config/env';
import { logger } from '../lib/logger';

/* bigint (count) as a number; a date (no time) as the text YYYY-MM-DD it is, never shifted by a time zone. */
types.setTypeParser(types.builtins.INT8, (v) => Number(v));
types.setTypeParser(types.builtins.DATE, (v) => v);

export const SCHEMA = env.DB_SCHEMA;

export const pool = new Pool({
  host: env.DB_HOST,
  port: env.DB_PORT,
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  max: env.DB_POOL_MAX,
  ssl: env.DB_SSL ? { rejectUnauthorized: true } : undefined,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
  statement_timeout: 30_000,
  application_name: 'forms-platform',
  /* Every connection works in the platform's own schema. */
  options: `-c search_path=${SCHEMA}`,
});
pool.on('error', (err) => logger.error({ err }, 'idle database connection failed'));

/* Something that runs SQL: the pool, or the client of a transaction. */
export interface Db {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

/* Rows of a statement (parameters only through $1, $2, …). */
export async function rows<T extends QueryResultRow>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

export async function one<T extends QueryResultRow>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T | null> {
  return (await rows<T>(sql, params, db))[0] ?? null;
}

/* Work to do after the transaction committed (e.g. remove files that are no longer referenced, wake the mailer). */
export type AfterCommit = (task: () => Promise<void> | void) => void;
export type TxClient = PoolClient & { afterCommit: AfterCommit };

async function run<T>(setup: (c: PoolClient) => Promise<unknown>, work: (client: TxClient) => Promise<T>): Promise<T> {
  const client = (await pool.connect()) as TxClient;
  const tasks: (() => Promise<void> | void)[] = [];
  client.afterCommit = (task) => tasks.push(task);
  let result: T;
  try {
    await client.query('BEGIN');
    await setup(client);
    result = await work(client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  for (const task of tasks)
    await Promise.resolve()
      .then(task)
      .catch((err) => logger.error({ err }, 'after-commit task failed'));
  return result;
}

/*
 * A transaction in the context of one project: Row-Level Security shows and accepts only that project's rows. Both settings
 * are transaction-local (set_config(…, true)), so a pooled connection never carries them to the next request.
 */
export const withTenant = <T>(projectId: string, work: (client: TxClient) => Promise<T>): Promise<T> =>
  run(
    (c) => c.query(`SELECT set_config('app.project_id', $1, true), set_config('app.rls_bypass', 'off', true)`, [projectId]),
    work,
  );

/*
 * A transaction across projects: platform administration, slug resolution, sign-in (memberships of every project) and
 * background jobs. Every use is a deliberate, reviewed code path; request handlers of a project never get one.
 */
export const withSystem = <T>(work: (client: TxClient) => Promise<T>): Promise<T> =>
  run((c) => c.query(`SELECT set_config('app.project_id', '', true), set_config('app.rls_bypass', 'on', true)`), work);

/* A plain transaction (tenant tables look empty in it). */
export const transaction = <T>(work: (client: TxClient) => Promise<T>): Promise<T> => run(async () => undefined, work);

/* Until the transaction ends: one holder of `key` at a time. */
export const lockKey = (db: Db, key: string) => db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);

/*
 * One run at a time per key, across processes: a session lock on a connection of its own (freed if the process dies).
 * Returns null when another process holds it.
 */
export async function exclusively<T>(key: string, work: () => Promise<T>): Promise<T | null> {
  const client = await pool.connect();
  let locked = false;
  try {
    const { rows: r } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [key]);
    locked = r[0]!.ok;
    if (!locked) return null;
    return await work();
  } finally {
    if (locked)
      await client
        .query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key])
        .catch((err) => logger.error({ err }, 'could not release a lock'));
    client.release();
  }
}
