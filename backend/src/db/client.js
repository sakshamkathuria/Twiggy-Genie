import { resolve } from 'node:path';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PROJECT_ROOT } from '../env.js';
import { logServerError } from '../lib/logger.js';
import { withDbRetry } from '../lib/retry.js';
import * as schema from './schema.js';

export const MIGRATIONS_DIR = resolve(PROJECT_ROOT, 'backend', 'drizzle');

export const DEFAULT_POOL_OPTIONS = {
  connectionTimeoutMillis: 15_000,
  idleTimeoutMillis: 30_000,
  max: 10,
};

export function createPgDb(connectionString, poolOptions = {}) {
  const pool = new pg.Pool({
    ...DEFAULT_POOL_OPTIONS,
    ...poolOptions,
    connectionString,
  });

  // Prevent dropped idle connections (e.g. Neon suspend) from crashing the process.
  pool.on('error', (err) => {
    logServerError('pg.pool idle error', err);
  });

  const db = drizzle(pool, { schema });
  return { db, pool };
}

/**
 * Wakes a sleeping database (e.g. Neon cold start) with a simple read-only query,
 * retrying only transient connection errors (max 2 retries).
 */
export async function wakeDatabase(pool, retryOpts = {}) {
  return withDbRetry(() => pool.query('SELECT 1'), retryOpts);
}
