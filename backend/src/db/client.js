import { resolve } from 'node:path';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PROJECT_ROOT } from '../env.js';
import * as schema from './schema.js';

export const MIGRATIONS_DIR = resolve(PROJECT_ROOT, 'backend', 'drizzle');

export function createPgDb(connectionString) {
  const pool = new pg.Pool({ connectionString });
  const db = drizzle(pool, { schema });
  return { db, pool };
}
