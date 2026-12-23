import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';
import { HttpError } from '../src/lib/errors.js';
import { formatErrorChain } from '../src/lib/logger.js';
import { isTransientDbError, withRetryableTransaction } from '../src/lib/retry.js';

describe('Part A: cold-start logging, transient retries, and commit safety', () => {
  let client;
  let db;

  beforeAll(async () => {
    client = new PGlite();
    db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    await seedDatabase(db, loadDatasetFromDisk());
  });

  afterAll(async () => {
    await client.close();
  });

  it('retries a transient failure before commit and returns 200 with exactly one user', async () => {
    let attempts = 0;
    const app = createApp(loadConfig({}), {
      db,
      retry: { backoffMs: [0, 0] },
      transactionRunner: async (database, fn) => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error('Connection terminated unexpectedly');
          err.code = 'ECONNRESET';
          throw err;
        }
        return database.transaction(fn);
      },
    });

    const usersBefore = (await db.select().from(schema.users)).length;
    const res = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: [], city: 'Bengaluru' });

    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['token']);
    expect(attempts).toBe(2);

    const usersAfter = (await db.select().from(schema.users)).length;
    expect(usersAfter).toBe(usersBefore + 1);
  });

  it('does NOT retry when COMMIT was already sent and returns 503', async () => {
    let attempts = 0;
    const app = createApp(loadConfig({}), {
      db,
      retry: { backoffMs: [0, 0] },
      transactionRunner: async (_database, _fn, markCommitSent) => {
        attempts += 1;
        markCommitSent();
        const err = new Error('Connection terminated unexpectedly');
        err.code = 'ECONNRESET';
        throw err;
      },
    });

    const res = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: [], city: 'Bengaluru' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('COMMIT_OUTCOME_UNKNOWN');
    expect(attempts).toBe(1);
  });

  it('exhausts at most 2 retries on permanent transient failures and returns clean 503', async () => {
    let attempts = 0;
    const app = createApp(loadConfig({}), {
      db,
      retry: { backoffMs: [0, 0] },
      transactionRunner: async () => {
        attempts += 1;
        const err = new Error('the database system is starting up');
        err.code = '57P03';
        throw err;
      },
    });

    const res = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: [], city: 'Bengaluru' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
    expect(attempts).toBe(3); // 1 initial + 2 retries
  });

  it('never retries validation, auth, or constraint errors', async () => {
    const constraintErr = new Error('duplicate key value violates unique constraint');
    constraintErr.code = '23505';
    expect(isTransientDbError(constraintErr)).toBe(false);
    expect(isTransientDbError(new HttpError(400, 'bad input'))).toBe(false);
    expect(isTransientDbError(new HttpError(401, 'unauthorized'))).toBe(false);

    let attempts = 0;
    await expect(
      withRetryableTransaction(
        async () => {
          attempts += 1;
          throw constraintErr;
        },
        { backoffMs: [0, 0] }
      )
    ).rejects.toThrow(/duplicate key/);
    expect(attempts).toBe(1);
  });

  it('formatErrorChain preserves name, code, message, and cause chain while scrubbing secrets', () => {
    const root = new Error('connect failed for postgresql://alice:secret@example.invalid/db');
    root.code = 'ECONNRESET';
    const outer = new Error('Failed query with Bearer super-secret-token-123');
    outer.cause = root;

    const chain = formatErrorChain(outer);
    expect(chain).toHaveLength(2);
    expect(chain[0].name).toBe('Error');
    expect(chain[0].message).not.toContain('super-secret-token-123');
    expect(chain[0].message).toContain('Bearer [REDACTED]');
    expect(chain[1].code).toBe('ECONNRESET');
    expect(chain[1].message).not.toContain('alice:secret');
    expect(chain[1].message).toContain('[REDACTED_DATABASE_URL]');
  });

  it('wakeDatabase and runMigrateWorkflow retry transient failures and fail cleanly on permanent ones', async () => {
    const { wakeDatabase } = await import('../src/db/client.js');
    const { runMigrateWorkflow } = await import('../src/db/migrate.js');

    let wakeCalls = 0;
    let migrateCalls = 0;
    const flakyPool = {
      async query() {
        wakeCalls += 1;
        if (wakeCalls === 1) {
          const err = new Error('the database system is starting up');
          err.code = '57P03';
          throw err;
        }
        return { rows: [{ '?column?': 1 }] };
      },
    };

    await runMigrateWorkflow({
      pool: flakyPool,
      db: {},
      retryOpts: { backoffMs: [0, 0] },
      migrateFn: async () => {
        migrateCalls += 1;
      },
    });
    expect(wakeCalls).toBe(2);
    expect(migrateCalls).toBe(1);

    let permCalls = 0;
    const deadPool = {
      async query() {
        permCalls += 1;
        const err = new Error('Connection terminated unexpectedly');
        err.code = 'ECONNRESET';
        throw err;
      },
    };
    await expect(
      wakeDatabase(deadPool, { backoffMs: [0, 0] })
    ).rejects.toMatchObject({ statusCode: 503, code: 'SERVICE_UNAVAILABLE' });
    expect(permCalls).toBe(3);

    // SQL / constraint error during wake/migrate is never retried.
    let sqlCalls = 0;
    const sqlErrPool = {
      async query() {
        sqlCalls += 1;
        const err = new Error('syntax error at or near SELECT');
        err.code = '42601';
        throw err;
      },
    };
    await expect(wakeDatabase(sqlErrPool, { backoffMs: [0, 0] })).rejects.toThrow(/syntax error/);
    expect(sqlCalls).toBe(1);
  });
});
