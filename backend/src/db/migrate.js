import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { loadRootEnv } from '../env.js';
import { requireDatabaseUrl } from '../config.js';
import { MIGRATIONS_DIR, createPgDb } from './client.js';

export async function runMigrations(db, migrationsFolder = MIGRATIONS_DIR) {
  await migrate(db, { migrationsFolder });
}

async function main() {
  loadRootEnv();
  const databaseUrl = requireDatabaseUrl(process.env);
  const { db, pool } = createPgDb(databaseUrl);
  try {
    await runMigrations(db);
    console.log('Migrations applied successfully.');
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('Migration failed:', err.message);
    process.exit(1);
  });
}
