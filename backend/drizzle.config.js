import { loadRootEnv } from './src/env.js';
import { defineConfig } from 'drizzle-kit';

loadRootEnv();

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.js',
  out: './drizzle',
  ...(process.env.DATABASE_URL
    ? { dbCredentials: { url: process.env.DATABASE_URL } }
    : {}),
});
