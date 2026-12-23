import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { loadRootEnv } from '../env.js';
import { requireDatabaseUrl } from '../config.js';
import { logServerError } from '../lib/logger.js';
import { withDbRetry } from '../lib/retry.js';
import { createPgDb, wakeDatabase } from './client.js';
import {
  cities,
  dishes,
  restaurants,
} from './schema.js';

/**
 * Read-only database verification summary. Never selects or prints
 * `restaurants.description` or any connection string / secret.
 */
export async function verifyDatabase(db) {
  const [cityRows, restaurantTotalRows, cityCountRows, closedRows, hoursRows] = await Promise.all([
    db.select().from(cities).orderBy(cities.name),
    db.select({ count: sql`count(*)::int` }).from(restaurants),
    db
      .select({ city: restaurants.city, count: sql`count(*)::int` })
      .from(restaurants)
      .groupBy(restaurants.city)
      .orderBy(restaurants.city),
    db
      .select({ count: sql`count(*)::int` })
      .from(restaurants)
      .where(eq(restaurants.is_open, false)),
    db
      .select({ open_hours: restaurants.open_hours, count: sql`count(*)::int` })
      .from(restaurants)
      .groupBy(restaurants.open_hours)
      .orderBy(restaurants.open_hours),
  ]);

  const [dishTotalRows, vegTypeRows, jainRows, allergenResult] = await Promise.all([
    db.select({ count: sql`count(*)::int` }).from(dishes),
    db
      .select({ veg_type: dishes.veg_type, count: sql`count(*)::int` })
      .from(dishes)
      .groupBy(dishes.veg_type)
      .orderBy(dishes.veg_type),
    db
      .select({ count: sql`count(*)::int` })
      .from(dishes)
      .where(eq(dishes.jain_friendly, true)),
    db.execute(
      sql`SELECT allergen, count(*)::int AS count FROM dishes, unnest(allergens) AS allergen GROUP BY allergen ORDER BY allergen`
    ),
  ]);

  const allergenRows = allergenResult.rows ?? allergenResult;

  // Deliberately omit `description` (untrusted text).
  const [r001] = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      open_hours: restaurants.open_hours,
      is_open: restaurants.is_open,
      price_band: restaurants.price_band,
    })
    .from(restaurants)
    .where(eq(restaurants.id, 'R001'));

  const [d0001] = await db.select().from(dishes).where(eq(dishes.id, 'D0001'));

  return {
    cities: cityRows,
    restaurants: {
      total: restaurantTotalRows[0].count,
      byCity: Object.fromEntries(cityCountRows.map((r) => [r.city, r.count])),
      closed: closedRows[0].count,
      byOpenHours: Object.fromEntries(hoursRows.map((r) => [r.open_hours, r.count])),
    },
    dishes: {
      total: dishTotalRows[0].count,
      byVegType: Object.fromEntries(vegTypeRows.map((r) => [r.veg_type, r.count])),
      jainFriendly: jainRows[0].count,
      byAllergen: Object.fromEntries(allergenRows.map((r) => [r.allergen, Number(r.count)])),
    },
    sample: {
      R001: r001 ?? null,
      D0001: d0001 ?? null,
    },
  };
}

async function main() {
  loadRootEnv();
  const databaseUrl = requireDatabaseUrl(process.env);
  const { db, pool } = createPgDb(databaseUrl);
  try {
    await wakeDatabase(pool);
    const report = await withDbRetry(() => verifyDatabase(db));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    logServerError('db:verify failed', err);
    process.exit(1);
  });
}
