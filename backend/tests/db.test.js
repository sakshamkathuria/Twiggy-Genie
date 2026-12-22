import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';
import { verifyDatabase } from '../src/db/verify.js';

async function createTestDb() {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return { client, db };
}

describe('database schema, migrations, and seeding (PGlite)', () => {
  it('applies migrations, seeds exact counts and sample rows, and omits description from verify', async () => {
    const { client, db } = await createTestDb();
    try {
      const dataset = loadDatasetFromDisk();
      await seedDatabase(db, dataset);

      const report = await verifyDatabase(db);

      expect(report.cities).toHaveLength(6);
      expect(report.restaurants.total).toBe(120);
      expect(report.restaurants.byCity).toEqual({
        Bengaluru: 20,
        Chennai: 20,
        Delhi: 20,
        Hyderabad: 20,
        Mumbai: 20,
        Pune: 20,
      });
      expect(report.restaurants.closed).toBe(9);
      expect(report.restaurants.byOpenHours).toEqual({
        '10:00-23:00': 108,
        '18:00-02:00': 12,
      });

      expect(report.dishes.total).toBe(3000);
      expect(report.dishes.byVegType).toEqual({
        egg: 193,
        nonveg: 775,
        veg: 2032,
      });
      expect(report.dishes.jainFriendly).toBe(768);
      expect(report.dishes.byAllergen).toEqual({
        dairy: 860,
        egg: 255,
        gluten: 732,
        peanut: 372,
        shellfish: 191,
        soy: 375,
        tree_nut: 348,
      });

      expect(report.sample.R001).toEqual({
        id: 'R001',
        name: 'Chaat Hub 1',
        city: 'Bengaluru',
        cuisine: 'South Indian',
        lat: 13.04221,
        lng: 77.61355,
        rating: 4.7,
        open_hours: '10:00-23:00',
        is_open: true,
        price_band: 2,
      });
      expect(report.sample.R001).not.toHaveProperty('description');

      expect(report.sample.D0001).toEqual({
        id: 'D0001',
        restaurant_id: 'R001',
        name: 'Mysore Masala Dosa',
        veg_type: 'veg',
        jain_friendly: false,
        spice_level: 4,
        allergens: [],
        price: 343,
        prep_minutes: 10,
        rating: 4.1,
      });
    } finally {
      await client.close();
    }
  });

  it('is idempotent when seeded twice and leaves user carts and orders untouched', async () => {
    const { client, db } = await createTestDb();
    try {
      const dataset = loadDatasetFromDisk();
      await seedDatabase(db, dataset);

      const firstReport = await verifyDatabase(db);

      const [user] = await db
        .insert(schema.users)
        .values({ email: 'alice@example.com', password_hash: 'hash-placeholder' })
        .returning();

      await db.insert(schema.profiles).values({
        user_id: user.id,
        diet: 'veg',
        allergens: ['peanut'],
        default_budget: 500,
        address_street: '1 Main Rd',
        address_area: 'Indiranagar',
        address_city: 'Bengaluru',
        address_pincode: '560038',
      });

      const [cart] = await db
        .insert(schema.carts)
        .values({ user_id: user.id, restaurant_id: 'R001' })
        .returning();

      const [cartItem] = await db
        .insert(schema.cartItems)
        .values({ cart_id: cart.id, dish_id: 'D0001', quantity: 2 })
        .returning();

      const [order] = await db
        .insert(schema.orders)
        .values({
          user_id: user.id,
          restaurant_id: 'R001',
          status: 'PLACED',
          total: 343,
          address_snapshot: {
            street: '1 Main Rd',
            area: 'Indiranagar',
            city: 'Bengaluru',
            pincode: '560038',
          },
        })
        .returning();

      const [orderItem] = await db
        .insert(schema.orderItems)
        .values({
          order_id: order.id,
          dish_id: 'D0001',
          name_snapshot: 'Mysore Masala Dosa',
          price_snapshot: 343,
          quantity: 1,
        })
        .returning();

      // Seed a second time
      await seedDatabase(db, dataset);

      const secondReport = await verifyDatabase(db);
      expect(secondReport).toEqual(firstReport);

      const [userAfter] = await db.select().from(schema.users).where(eq(schema.users.id, user.id));
      const [cartAfter] = await db.select().from(schema.carts).where(eq(schema.carts.id, cart.id));
      const [cartItemAfter] = await db
        .select()
        .from(schema.cartItems)
        .where(eq(schema.cartItems.id, cartItem.id));
      const [orderAfter] = await db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, order.id));
      const [orderItemAfter] = await db
        .select()
        .from(schema.orderItems)
        .where(eq(schema.orderItems.id, orderItem.id));

      expect(userAfter).toEqual(user);
      expect(cartAfter).toEqual(cart);
      expect(cartItemAfter).toEqual(cartItem);
      expect(orderAfter).toEqual(order);
      expect(orderItemAfter).toEqual(orderItem);
    } finally {
      await client.close();
    }
  });

  it('rejects a bad record before writing anything to the database', async () => {
    const { client, db } = await createTestDb();
    try {
      const dataset = loadDatasetFromDisk();
      const badDataset = {
        restaurants: dataset.restaurants,
        dishes: [
          ...dataset.dishes.slice(0, 10),
          {
            ...dataset.dishes[10],
            allergens: ['unknown_allergen'],
          },
        ],
      };

      await expect(seedDatabase(db, badDataset)).rejects.toThrow(/Invalid dish record/);

      const cityRows = await db.select().from(schema.cities);
      const restaurantRows = await db.select().from(schema.restaurants);
      const dishRows = await db.select().from(schema.dishes);
      expect(cityRows).toHaveLength(0);
      expect(restaurantRows).toHaveLength(0);
      expect(dishRows).toHaveLength(0);
    } finally {
      await client.close();
    }
  });

  it('enforces check, unique, and foreign key constraints at the database level', async () => {
    const { client, db } = await createTestDb();
    try {
      const dataset = loadDatasetFromDisk();
      await seedDatabase(db, dataset);

      // Unknown allergen on dishes
      await expect(
        client.query(
          `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
           VALUES ('D9999', 'R001', 'Bad Dish', 'veg', true, 1, ARRAY['sesame'], 100, 10, 4.0)`
        )
      ).rejects.toThrow();

      // Dish pointing to missing restaurant
      await expect(
        client.query(
          `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
           VALUES ('D9998', 'R999', 'Orphan Dish', 'veg', true, 1, ARRAY[]::text[], 100, 10, 4.0)`
        )
      ).rejects.toThrow();

      // Create user + cart (eval user with nullable email & password_hash)
      const [user] = await db.insert(schema.users).values({}).returning();
      const [cart] = await db
        .insert(schema.carts)
        .values({ user_id: user.id, restaurant_id: 'R001' })
        .returning();

      // Duplicate cart for same user
      await expect(
        client.query(
          `INSERT INTO carts (user_id, restaurant_id) VALUES ($1, 'R001')`,
          [user.id]
        )
      ).rejects.toThrow();

      // Zero quantity in cart_items
      await expect(
        client.query(
          `INSERT INTO cart_items (cart_id, dish_id, quantity) VALUES ($1, 'D0001', 0)`,
          [cart.id]
        )
      ).rejects.toThrow();

      // Unknown allergen on profiles
      await expect(
        client.query(
          `INSERT INTO profiles (user_id, diet, allergens, address_street, address_area, address_city, address_pincode)
           VALUES ($1, 'veg', ARRAY['mustard'], '1 St', 'Area', 'Bengaluru', '560001')`,
          [user.id]
        )
      ).rejects.toThrow();

      // Invalid order status & negative total
      await expect(
        client.query(
          `INSERT INTO orders (user_id, restaurant_id, status, total, address_snapshot)
           VALUES ($1, 'R001', 'PENDING', 100, '{}'::jsonb)`,
          [user.id]
        )
      ).rejects.toThrow();

      await expect(
        client.query(
          `INSERT INTO orders (user_id, restaurant_id, status, total, address_snapshot)
           VALUES ($1, 'R001', 'PLACED', -5, '{}'::jsonb)`,
          [user.id]
        )
      ).rejects.toThrow();
    } finally {
      await client.close();
    }
  });
});
