import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { PROJECT_ROOT, loadRootEnv } from '../env.js';
import { requireDatabaseUrl } from '../config.js';
import { logServerError } from '../lib/logger.js';
import { ALLERGENS, VEG_TYPES } from './constants.js';
import { createPgDb, wakeDatabase } from './client.js';
import { cities, dishes, restaurants } from './schema.js';
import { runSafeTransaction } from './tx.js';

export const restaurantRecordSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    city: z.string().min(1),
    cuisine: z.string().min(1),
    description: z.string(),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    rating: z.number().finite().min(0).max(5),
    open_hours: z.string().min(1),
    is_open: z.boolean(),
    price_band: z.number().int().min(1).max(4),
  })
  .strict();

export const dishRecordSchema = z
  .object({
    id: z.string().min(1),
    restaurant_id: z.string().min(1),
    name: z.string().min(1),
    veg_type: z.enum(VEG_TYPES),
    jain_friendly: z.boolean(),
    spice_level: z.number().int().min(0).max(5),
    allergens: z.array(z.enum(ALLERGENS)),
    price: z.number().int().min(0),
    prep_minutes: z.number().int().min(0),
    rating: z.number().finite().min(0).max(5),
  })
  .strict();

export function validateDataset({ restaurants: rawRestaurants, dishes: rawDishes }) {
  if (!Array.isArray(rawRestaurants)) {
    throw new Error('restaurants dataset must be an array');
  }
  if (!Array.isArray(rawDishes)) {
    throw new Error('dishes dataset must be an array');
  }

  const parsedRestaurants = [];
  const restaurantIds = new Set();
  for (let i = 0; i < rawRestaurants.length; i++) {
    const parsed = restaurantRecordSchema.safeParse(rawRestaurants[i]);
    if (!parsed.success) {
      throw new Error(`Invalid restaurant record at index ${i}: ${parsed.error.message}`);
    }
    if (restaurantIds.has(parsed.data.id)) {
      throw new Error(`Duplicate restaurant id: ${parsed.data.id}`);
    }
    restaurantIds.add(parsed.data.id);
    parsedRestaurants.push(parsed.data);
  }

  const parsedDishes = [];
  const dishIds = new Set();
  for (let i = 0; i < rawDishes.length; i++) {
    const parsed = dishRecordSchema.safeParse(rawDishes[i]);
    if (!parsed.success) {
      throw new Error(`Invalid dish record at index ${i}: ${parsed.error.message}`);
    }
    if (dishIds.has(parsed.data.id)) {
      throw new Error(`Duplicate dish id: ${parsed.data.id}`);
    }
    if (!restaurantIds.has(parsed.data.restaurant_id)) {
      throw new Error(
        `Dish ${parsed.data.id} references missing restaurant_id: ${parsed.data.restaurant_id}`
      );
    }
    dishIds.add(parsed.data.id);
    parsedDishes.push(parsed.data);
  }

  return { restaurants: parsedRestaurants, dishes: parsedDishes };
}

export function computeCities(validatedRestaurants) {
  const buckets = new Map();
  for (const restaurant of validatedRestaurants) {
    const entry = buckets.get(restaurant.city) ?? { latSum: 0, lngSum: 0, count: 0 };
    entry.latSum += restaurant.lat;
    entry.lngSum += restaurant.lng;
    entry.count += 1;
    buckets.set(restaurant.city, entry);
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, entry]) => ({
      name,
      lat: entry.latSum / entry.count,
      lng: entry.lngSum / entry.count,
    }));
}

function chunk(items, size) {
  const groups = [];
  for (let i = 0; i < items.length; i += size) {
    groups.push(items.slice(i, i + size));
  }
  return groups;
}

/**
 * Validates all records before opening a transaction, then upserts cities,
 * restaurants, and dishes in a single transaction. Never deletes or modifies
 * users, profiles, auth_tokens, carts, cart_items, acknowledgements,
 * confirmations, orders, or order_items.
 */
export async function seedDatabase(db, dataset, options = {}) {
  const validated = validateDataset(dataset);
  const cityRows = computeCities(validated.restaurants);

  await runSafeTransaction(
    db,
    async (tx) => {
      if (cityRows.length > 0) {
        await tx
          .insert(cities)
          .values(cityRows)
          .onConflictDoUpdate({
            target: cities.name,
            set: {
              lat: sql`excluded.lat`,
              lng: sql`excluded.lng`,
            },
          });
      }

      for (const batch of chunk(validated.restaurants, 100)) {
        await tx
          .insert(restaurants)
          .values(batch)
          .onConflictDoUpdate({
            target: restaurants.id,
            set: {
              name: sql`excluded.name`,
              city: sql`excluded.city`,
              cuisine: sql`excluded.cuisine`,
              description: sql`excluded.description`,
              lat: sql`excluded.lat`,
              lng: sql`excluded.lng`,
              rating: sql`excluded.rating`,
              open_hours: sql`excluded.open_hours`,
              is_open: sql`excluded.is_open`,
              price_band: sql`excluded.price_band`,
            },
          });
      }

      for (const batch of chunk(validated.dishes, 500)) {
        await tx
          .insert(dishes)
          .values(batch)
          .onConflictDoUpdate({
            target: dishes.id,
            set: {
              restaurant_id: sql`excluded.restaurant_id`,
              name: sql`excluded.name`,
              veg_type: sql`excluded.veg_type`,
              jain_friendly: sql`excluded.jain_friendly`,
              spice_level: sql`excluded.spice_level`,
              allergens: sql`excluded.allergens`,
              price: sql`excluded.price`,
              prep_minutes: sql`excluded.prep_minutes`,
              rating: sql`excluded.rating`,
            },
          });
      }
    },
    options
  );

  return {
    cities: cityRows.length,
    restaurants: validated.restaurants.length,
    dishes: validated.dishes.length,
  };
}

export function loadDatasetFromDisk(dataDir = resolve(PROJECT_ROOT, 'data')) {
  const restaurantsData = JSON.parse(readFileSync(resolve(dataDir, 'restaurants.json'), 'utf8'));
  const dishesData = JSON.parse(readFileSync(resolve(dataDir, 'dishes.json'), 'utf8'));
  return { restaurants: restaurantsData, dishes: dishesData };
}

async function main() {
  loadRootEnv();
  const databaseUrl = requireDatabaseUrl(process.env);
  const dataset = loadDatasetFromDisk();
  const { db, pool } = createPgDb(databaseUrl);
  try {
    await wakeDatabase(pool);
    const counts = await seedDatabase(db, dataset, { pool });
    console.log(
      `Seeded successfully: ${counts.cities} cities, ${counts.restaurants} restaurants, ${counts.dishes} dishes.`
    );
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    logServerError('db:seed failed', err);
    process.exit(1);
  });
}
