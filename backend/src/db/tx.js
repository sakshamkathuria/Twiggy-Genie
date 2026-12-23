import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';
import { withRetryableTransaction } from '../lib/retry.js';

/**
 * Executes `fn(tx)` inside a database transaction with safe retry semantics.
 *
 * When `pool` is provided (node-postgres production/concurrency runtime), this
 * acquires a client and explicitly runs BEGIN / COMMIT / ROLLBACK, calling
 * `markCommitSent()` right before issuing COMMIT so an unknown commit outcome
 * is NEVER retried.
 *
 * When `pool` is absent (e.g. PGlite single-connection tests), it falls back
 * to Drizzle's `db.transaction(fn)` inside `withRetryableTransaction`.
 */
export async function runSafeTransaction(db, fn, options = {}) {
  const { pool, ...retryOpts } = options;

  if (pool) {
    return withRetryableTransaction(async (markCommitSent) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx = drizzlePg(client, { schema });
        const result = await fn(tx);
        markCommitSent();
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback failure on broken socket.
        }
        throw err;
      } finally {
        client.release();
      }
    }, retryOpts);
  }

  return withRetryableTransaction(async (markCommitSent) => {
    if (options.transactionRunner) {
      return options.transactionRunner(db, fn, markCommitSent);
    }
    return db.transaction(fn);
  }, retryOpts);
}
