import { eq } from 'drizzle-orm';
import { loadRootEnv } from '../env.js';
import { createPgDb } from './client.js';
import { runMigrations } from './migrate.js';
import { orders } from './schema.js';
import { loadDatasetFromDisk, seedDatabase } from './seed.js';
import { createEvalToken, resolveUserByToken } from '../services/authService.js';
import { addToCart, updateCartItem } from '../services/cartService.js';
import { placeOrder, previewOrder } from '../services/orderService.js';

function assertSafeTestDatabaseUrl(env) {
  const testUrlRaw = env.TEST_DATABASE_URL?.trim();
  if (!testUrlRaw) {
    throw new Error('TEST_DATABASE_URL is required for npm run test:concurrency.');
  }

  const mainUrlRaw = env.DATABASE_URL?.trim();
  let testUrl;
  try {
    testUrl = new URL(testUrlRaw);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL.');
  }

  if (mainUrlRaw) {
    let mainUrl;
    try {
      mainUrl = new URL(mainUrlRaw);
    } catch {
      mainUrl = null;
    }
    if (
      mainUrl &&
      mainUrl.hostname.toLowerCase() === testUrl.hostname.toLowerCase() &&
      mainUrl.pathname === testUrl.pathname
    ) {
      throw new Error(
        'Refusing to run concurrency test: TEST_DATABASE_URL points to the same host and database as DATABASE_URL.'
      );
    }
  }

  return testUrlRaw;
}

async function main() {
  loadRootEnv();
  const testDbUrl = assertSafeTestDatabaseUrl(process.env);

  const { db, pool } = createPgDb(testDbUrl, { max: 15, connectionTimeoutMillis: 15_000 });
  const daytimeNow = () => {
    const baseUtc = Date.UTC(2026, 11, 24, 12, 0, 0);
    return new Date(baseUtc - (5 * 60 + 30) * 60 * 1000);
  };

  try {
    await runMigrations(db);
    await seedDatabase(db, loadDatasetFromDisk());

    const duplicateTrials = 20;
    const simultaneousCalls = 10;

    for (let trial = 1; trial <= duplicateTrials; trial++) {
      const { token } = await createEvalToken(
        db,
        { diet: 'veg', allergens: [], city: 'Bengaluru' },
        { now: daytimeNow, pool }
      );
      const { userId } = await resolveUserByToken(db, token, { now: daytimeNow });

      await addToCart(db, userId, { dish_id: 'D0001', quantity: 1 }, { now: daytimeNow, pool });
      const preview = await previewOrder(db, userId, {}, { now: daytimeNow, pool });

      const results = await Promise.allSettled(
        Array.from({ length: simultaneousCalls }, () =>
          placeOrder(db, userId, { confirmation_id: preview.confirmation_id }, { now: daytimeNow, pool })
        )
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      if (fulfilled.length !== 1) {
        throw new Error(`Trial ${trial}: expected exactly 1 fulfilled order, got ${fulfilled.length}`);
      }
      const orderId = fulfilled[0].value.order_id;
      for (const r of rejected) {
        if (r.reason?.code !== 'ALREADY_USED' || r.reason?.extra?.order_id !== orderId) {
          throw new Error(
            `Trial ${trial}: unexpected rejection code=${r.reason?.code} message=${r.reason?.message}`
          );
        }
      }

      const dbOrders = await db
        .select()
        .from(orders)
        .where(eq(orders.confirmation_id, preview.confirmation_id));
      if (dbOrders.length !== 1) {
        throw new Error(`Trial ${trial}: expected 1 DB row for confirmation, got ${dbOrders.length}`);
      }
    }
    console.log(
      `PASS: ${duplicateTrials} trials x ${simultaneousCalls} simultaneous place_order calls -> exactly 1 order per confirmation.`
    );

    const raceTrials = 10;
    let placedCount = 0;
    let blockedCount = 0;
    for (let trial = 1; trial <= raceTrials; trial++) {
      const { token } = await createEvalToken(
        db,
        { diet: 'veg', allergens: [], city: 'Bengaluru' },
        { now: daytimeNow, pool }
      );
      const { userId } = await resolveUserByToken(db, token, { now: daytimeNow });

      await addToCart(db, userId, { dish_id: 'D0001', quantity: 1 }, { now: daytimeNow, pool });
      const preview = await previewOrder(db, userId, {}, { now: daytimeNow, pool });

      const [placeResult, editResult] = await Promise.allSettled([
        placeOrder(db, userId, { confirmation_id: preview.confirmation_id }, { now: daytimeNow, pool }),
        updateCartItem(db, userId, 'D0001', { quantity: 3 }, { now: daytimeNow, pool }),
      ]);

      const dbOrders = await db
        .select()
        .from(orders)
        .where(eq(orders.confirmation_id, preview.confirmation_id));

      if (placeResult.status === 'fulfilled') {
        placedCount += 1;
        if (placeResult.value.total !== preview.total || dbOrders.length !== 1) {
          throw new Error(
            `Race trial ${trial}: placed order total ${placeResult.value.total} differed from preview ${preview.total}`
          );
        }
      } else {
        blockedCount += 1;
        if (placeResult.reason?.code !== 'CART_CHANGED' || dbOrders.length !== 0) {
          throw new Error(
            `Race trial ${trial}: expected CART_CHANGED and 0 orders, got code=${placeResult.reason?.code} rows=${dbOrders.length}`
          );
        }
      }

      if (editResult.status === 'rejected' && editResult.reason?.code !== 'CART_ITEM_NOT_FOUND') {
        throw new Error(
          `Race trial ${trial}: unexpected cart edit error code=${editResult.reason?.code} message=${editResult.reason?.message}`
        );
      }
    }
    console.log(
      `PASS: ${raceTrials} cart-edit vs place_order races -> placed=${placedCount}, blocked=${blockedCount}, zero mismatched orders.`
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Concurrency test failed:', err.message);
  process.exit(1);
});
