import { loadRootEnv } from './env.js';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { createPgDb } from './db/client.js';

loadRootEnv();

const config = loadConfig(process.env);
const poolBundle = config.DATABASE_URL ? createPgDb(config.DATABASE_URL) : null;
const app = createApp(config, poolBundle ? { db: poolBundle.db, pool: poolBundle.pool } : {});

const server = app.listen(config.PORT, () => {
  console.log(`Twiggy Genie backend listening on http://localhost:${config.PORT}`);
});

async function shutdown() {
  server.close();
  if (poolBundle) {
    await poolBundle.pool.end();
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

export { server };
