import { loadRootEnv } from './env.js';
import { loadConfig, requireDatabaseUrl } from './config.js';
import { createApp } from './app.js';
import { createPgDb } from './db/client.js';
import { logServerError } from './lib/logger.js';

loadRootEnv();

const config = loadConfig(process.env);
if (process.env.NODE_ENV === 'production') {
  requireDatabaseUrl(process.env);
}

const poolBundle = config.DATABASE_URL ? createPgDb(config.DATABASE_URL) : null;
const app = createApp(config, poolBundle ? { db: poolBundle.db, pool: poolBundle.pool } : {});

const server = app.listen(config.PORT, '0.0.0.0', () => {
  console.log(`Twiggy Genie backend listening on http://0.0.0.0:${config.PORT}`);
});

async function shutdown() {
  server.close();
  if (poolBundle) {
    await poolBundle.pool.end();
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (err) => {
  logServerError('unhandledRejection', err);
});

export { server };
