import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { loadRootEnv } from '../env.js';
import { requireDatabaseUrl } from '../config.js';
import { logServerError } from '../lib/logger.js';
import { MIGRATIONS_DIR, createPgDb, wakeDatabase } from './client.js';

export async function runMigrations(db, migrationsFolder = MIGRATIONS_DIR) {
  await migrate(db, { migrationsFolder });
}

/**
 * Wakes the database with transient-error retries, then applies migrations once.
 * Never retries a migration whose commit status could be uncertain, and never
 * retries SQL or constraint errors.
 */
export async function runMigrateWorkflow({ pool, db, migrationsFolder = MIGRATIONS_DIR, wakeFn = wakeDatabase, migrateFn = runMigrations, retryOpts = {} }) {
  await wakeFn(pool, retryOpts);
  await migrateFn(db, migrationsFolder);
}

async function main() {
  loadRootEnv();
  const databaseUrl = requireDatabaseUrl(process.env);
  const { db, pool } = createPgDb(databaseUrl);
  try {
    await runMigrateWorkflow({ pool, db });
    console.log('Migrations applied successfully.');
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    logServerError('db:migrate failed', err);
    process.exit(1);
  });
}
