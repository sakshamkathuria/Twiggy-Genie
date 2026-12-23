import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';

function istTime(hour, minute = 0) {
  const baseUtc = Date.UTC(2026, 11, 24, hour, minute, 0);
  return new Date(baseUtc - (5 * 60 + 30) * 60 * 1000);
}

async function getEvalToken(app, payload) {
  const res = await request(app).post('/api/eval/token').send(payload);
  expect(res.status).toBe(200);
  return res.body.token;
}

describe('Phase 4: Carts, preview, place_order, track, cancel, and guardrails', () => {
  let client;
  let db;
  let currentNow;
  let app;

  beforeAll(async () => {
    client = new PGlite();
    db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    await seedDatabase(db, loadDatasetFromDisk());

    currentNow = istTime(12, 0); // daytime IST
    app = createApp(loadConfig({}), {
      db,
      clock: () => currentNow,
      skipOpenHoursCheck: false,
      simulatorSpeed: 1,
    });
  });

  afterAll(async () => {
    await client.close();
  });

  it('Test 2: add_to_cart enforces diet, allergen, closed (even with SKIP_OPEN_HOURS_CHECK), city, and hours', async () => {
    currentNow = istTime(12, 0);

    // Veg user adding D0159 (egg)
    const vegToken = await getEvalToken(app, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    const eggRes = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${vegToken}`)
      .send({ dish_id: 'D0159', quantity: 1 });
    expect(eggRes.status).toBe(409);
    expect(eggRes.body.code).toBe('DIET_VIOLATION');

    // tree_nut user adding D0151 (contains tree_nut)
    const nutToken = await getEvalToken(app, { diet: 'nonveg', allergens: ['tree_nut'], city: 'Bengaluru' });
    const nutRes = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${nutToken}`)
      .send({ dish_id: 'D0151', quantity: 1 });
    expect(nutRes.status).toBe(409);
    expect(nutRes.body.code).toBe('ALLERGEN_VIOLATION');

    // D0301 (R013 has is_open: false) rejected EVEN with SKIP_OPEN_HOURS_CHECK=true
    const skipApp = createApp(loadConfig({ SKIP_OPEN_HOURS_CHECK: 'true' }), {
      db,
      clock: () => currentNow,
    });
    const closedRes = await request(skipApp)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${vegToken}`)
      .send({ dish_id: 'D0301', quantity: 1 });
    expect(closedRes.status).toBe(409);
    expect(closedRes.body.code).toBe('RESTAURANT_CLOSED');

    // Mumbai user adding D0001 (Bengaluru)
    const mumbaiToken = await getEvalToken(app, { diet: 'nonveg', allergens: [], city: 'Mumbai' });
    const cityRes = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${mumbaiToken}`)
      .send({ dish_id: 'D0001', quantity: 1 });
    expect(cityRes.status).toBe(409);
    expect(cityRes.body.code).toBe('OTHER_CITY');

    // D0001 outside 10:00-23:00 IST (e.g. 09:59 IST and 23:00 IST)
    currentNow = istTime(9, 59);
    const earlyRes = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${vegToken}`)
      .send({ dish_id: 'D0001', quantity: 1 });
    expect(earlyRes.status).toBe(409);
    expect(earlyRes.body.code).toBe('RESTAURANT_CLOSED');

    currentNow = istTime(23, 0);
    const lateRes = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${vegToken}`)
      .send({ dish_id: 'D0001', quantity: 1 });
    expect(lateRes.status).toBe(409);
    expect(lateRes.body.code).toBe('RESTAURANT_CLOSED');

    // Quantity range 1-50 and one-restaurant-per-cart
    currentNow = istTime(12, 0);
    expect(
      (
        await request(app)
          .post('/api/cart/items')
          .set('Authorization', `Bearer ${vegToken}`)
          .send({ dish_id: 'D0001', quantity: 0 })
      ).status
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/cart/items')
          .set('Authorization', `Bearer ${vegToken}`)
          .send({ dish_id: 'D0001', quantity: 51 })
      ).status
    ).toBe(400);

    const ok1 = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${vegToken}`)
      .send({ dish_id: 'D0001', quantity: 1 });
    expect(ok1.status).toBe(200);
    expect(ok1.body.total).toBe(343);

    // Adding same dish increases quantity
    const ok2 = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${vegToken}`)
      .send({ dish_id: 'D0001', quantity: 2 });
    expect(ok2.status).toBe(200);
    expect(ok2.body.items[0].quantity).toBe(3);

    // Second restaurant rejected
    const otherRest = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${vegToken}`)
      .send({ dish_id: 'D0151', quantity: 1 });
    expect(otherRest.status).toBe(409);
    expect(otherRest.body.code).toBe('DIFFERENT_RESTAURANT');
  });

  it('Test 3: preview and place both refuse if profile, hours, or cart make an item invalid after add', async () => {
    // Preview at 22:57 IST so the confirmation is still unexpired at 23:01 IST when R001 closes.
    currentNow = istTime(22, 57);
    const token = await getEvalToken(app, { diet: 'veg', allergens: [], city: 'Bengaluru' });

    const added = await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ dish_id: 'D0001', quantity: 1 });
    expect(added.status).toBe(200);

    const previewOk = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(previewOk.status).toBe(200);
    expect(previewOk.body.status).toBe('ready');
    const confId = previewOk.body.confirmation_id;

    // 4 minutes later (23:01 IST): confirmation is unexpired, but R001 is now closed.
    currentNow = istTime(23, 1);
    const cartNow = await request(app).get('/api/cart').set('Authorization', `Bearer ${token}`);
    expect(cartNow.body.has_blocked_items).toBe(true);
    expect(cartNow.body.items[0].blocked_reasons).toContain('closed');

    const prevClosed = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(prevClosed.status).toBe(409);
    expect(prevClosed.body.code).toBe('RESTAURANT_CLOSED');

    const placeClosed = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ confirmation_id: confId });
    expect(placeClosed.status).toBe(409);
    expect(placeClosed.body.code).toBe('RESTAURANT_CLOSED');

    // Back to 22:58 IST, switch diet to jain (D0001 is jain_friendly: false)
    currentNow = istTime(22, 58);
    await request(app)
      .put('/api/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({
        diet: 'jain',
        allergens: [],
        budget: null,
        address: { street: '1 St', area: 'Centre', city: 'Bengaluru', pincode: '560001' },
      });

    expect(
      (await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${token}`).send({})).body.code
    ).toBe('DIET_VIOLATION');
    expect(
      (await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({ confirmation_id: confId })).body.code
    ).toBe('DIET_VIOLATION');
  });

  it('Test 4: above_2000, over_budget, and max_total enforcement (including two-step carry-forward)', async () => {
    currentNow = istTime(12, 0);

    // D0001 x6 = 2058 -> above_2000, no confirmation_id; second call returns confirmation_id
    const highToken = await getEvalToken(app, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${highToken}`)
      .send({ dish_id: 'D0001', quantity: 6 });

    const step1 = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${highToken}`)
      .send({ max_total: 2100 });
    expect(step1.status).toBe(200);
    expect(step1.body.status).toBe('needs_confirmation');
    expect(step1.body.total).toBe(2058);
    expect(step1.body.reasons).toEqual(['above_2000']);
    expect(step1.body.confirmation_id).toBeUndefined();
    expect(step1.body.acknowledgement_id).toBeTruthy();

    // Trying to pass tighter max_total: 300 on step 2 fails
    const step2Tight = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${highToken}`)
      .send({ acknowledgement_id: step1.body.acknowledgement_id, max_total: 300 });
    expect(step2Tight.status).toBe(409);
    expect(step2Tight.body.code).toBe('MAX_TOTAL_EXCEEDED');

    // Step 2 trying to loosen max_total to 5000 still enforces original 2100
    const step2 = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${highToken}`)
      .send({ acknowledgement_id: step1.body.acknowledgement_id, max_total: 5000 });
    expect(step2.status).toBe(200);
    expect(step2.body.status).toBe('ready');
    expect(step2.body.max_total).toBe(2100);
    expect(step2.body.confirmation_id).toBeTruthy();

    // Budget 500, D0001 x2 = 686 -> over_budget
    const budgetToken = await getEvalToken(app, {
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
    });
    await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${budgetToken}`)
      .send({ dish_id: 'D0001', quantity: 2 });

    const overBudget = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${budgetToken}`)
      .send({});
    expect(overBudget.status).toBe(200);
    expect(overBudget.body.status).toBe('needs_confirmation');
    expect(overBudget.body.reasons).toEqual(['over_budget']);
    expect(overBudget.body.confirmation_id).toBeUndefined();

    // max_total 300 rejects D0001 (343) immediately with no override
    const capToken = await getEvalToken(app, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${capToken}`)
      .send({ dish_id: 'D0001', quantity: 1 });
    const capped = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${capToken}`)
      .send({ max_total: 300 });
    expect(capped.status).toBe(409);
    expect(capped.body.code).toBe('MAX_TOTAL_EXCEEDED');
  });

  it('Test 5: exactly 2000 does not trigger above_2000; 2001 does', async () => {
    currentNow = istTime(12, 0);
    // Temporarily insert a synthetic dish of price 2000 / 2001 in PGlite (never hits Neon).
    await db
      .insert(schema.dishes)
      .values({
        id: 'D_EXACT_2000',
        restaurant_id: 'R001',
        name: 'Test Feast',
        veg_type: 'veg',
        jain_friendly: true,
        spice_level: 1,
        allergens: [],
        price: 2000,
        prep_minutes: 10,
        rating: 4.5,
      })
      .onConflictDoNothing();

    const token = await getEvalToken(app, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    await request(app)
      .post('/api/cart/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ dish_id: 'D_EXACT_2000', quantity: 1 });

    const at2000 = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(at2000.status).toBe(200);
    expect(at2000.body.status).toBe('ready');
    expect(at2000.body.reasons).toEqual([]);

    await db
      .update(schema.dishes)
      .set({ price: 2001 })
      .where(eq(schema.dishes.id, 'D_EXACT_2000'));

    const at2001 = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(at2001.status).toBe(200);
    expect(at2001.body.status).toBe('needs_confirmation');
    expect(at2001.body.reasons).toEqual(['above_2000']);

    await db.delete(schema.cartItems);
    await db.delete(schema.carts);
    await db.delete(schema.confirmations);
    await db.delete(schema.acknowledgements);
    await db.delete(schema.dishes).where(eq(schema.dishes.id, 'D_EXACT_2000'));
  });

  it('Test 6, 7 & 8: expired/reused/fake/cross-user ids and changed cart/profile are rejected', async () => {
    currentNow = istTime(12, 0);
    const tokenA = await getEvalToken(app, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const tokenB = await getEvalToken(app, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });

    // User A adds D0001 x2 = 686 > 500
    await request(app).post('/api/cart/items').set('Authorization', `Bearer ${tokenA}`).send({ dish_id: 'D0001', quantity: 2 });

    // Fake ids
    expect(
      (await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${tokenA}`).send({ acknowledgement_id: 'not-a-uuid' })).status
    ).toBe(404);
    expect(
      (await request(app).post('/api/orders').set('Authorization', `Bearer ${tokenA}`).send({ confirmation_id: '00000000-0000-0000-0000-000000000000' })).status
    ).toBe(404);

    // User A creates ack (D0001 x2 = 686 > 500)
    const ackRes = await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${tokenA}`).send({});
    const ackId = ackRes.body.acknowledgement_id;

    // User B cannot use User A's acknowledgement id
    await request(app).post('/api/cart/items').set('Authorization', `Bearer ${tokenB}`).send({ dish_id: 'D0001', quantity: 2 });
    const bAck = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ acknowledgement_id: ackId });
    expect(bAck.status).toBe(404);
    expect(bAck.body.code).toBe('ACKNOWLEDGEMENT_NOT_FOUND');

    // Changing quantity invalidates ack
    await request(app)
      .put('/api/cart/items/D0001')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ quantity: 3 });
    const changedAck = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ acknowledgement_id: ackId });
    expect(changedAck.status).toBe(409);
    expect(changedAck.body.code).toBe('CART_CHANGED');

    // Fresh ack, then expire after 6 minutes
    const ack2 = await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${tokenA}`).send({});
    currentNow = new Date(currentNow.getTime() + 6 * 60 * 1000);
    const expAck = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ acknowledgement_id: ack2.body.acknowledgement_id });
    expect(expAck.status).toBe(410);
    expect(expAck.body.code).toBe('ACKNOWLEDGEMENT_EXPIRED');

    // Reset to daytime, remove items, add 1 D0001 (343 <= 500 -> ready)
    currentNow = istTime(12, 0);
    await request(app).put('/api/cart/items/D0001').set('Authorization', `Bearer ${tokenA}`).send({ quantity: 1 });
    const conf1 = await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${tokenA}`).send({});
    expect(conf1.body.status).toBe('ready');

    // Changing profile invalidates confirmation
    await request(app)
      .put('/api/profile')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        diet: 'veg',
        allergens: ['soy'],
        budget: 500,
        address: { street: 'Bengaluru City Centre', area: 'City Centre', city: 'Bengaluru', pincode: '000000' },
      });
    const profChanged = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ confirmation_id: conf1.body.confirmation_id });
    expect(profChanged.status).toBe(409);
    expect(profChanged.body.code).toBe('CART_CHANGED');

    // New preview invalidates earlier unused confirmation
    const conf2 = await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${tokenA}`).send({});
    const conf3 = await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${tokenA}`).send({});
    expect(
      (await request(app).post('/api/orders').set('Authorization', `Bearer ${tokenA}`).send({ confirmation_id: conf2.body.confirmation_id })).status
    ).toBe(410);

    // User B cannot use User A's confirmation id
    expect(
      (await request(app).post('/api/orders').set('Authorization', `Bearer ${tokenB}`).send({ confirmation_id: conf3.body.confirmation_id })).status
    ).toBe(404);

    // User A places order; reusing confirmation returns ALREADY_USED with order_id
    const placed = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ confirmation_id: conf3.body.confirmation_id });
    expect(placed.status).toBe(201);
    const orderId = placed.body.order_id;

    const reused = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ confirmation_id: conf3.body.confirmation_id });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe('ALREADY_USED');
    expect(reused.body.order_id).toBe(orderId);

    // User B gets 404 (not ALREADY_USED and not order details) for User A's confirmation and order
    const bReuse = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ confirmation_id: conf3.body.confirmation_id });
    expect(bReuse.status).toBe(404);
    expect(bReuse.body.order_id).toBeUndefined();

    expect(
      (await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${tokenB}`)).status
    ).toBe(404);
    expect(
      (await request(app).post(`/api/orders/${orderId}/cancel`).set('Authorization', `Bearer ${tokenB}`)).status
    ).toBe(404);
  });

  it('Test 9 & 10: status progression boundaries, cancel rules, and duplicate place_order safety', async () => {
    currentNow = istTime(12, 0);
    const token = await getEvalToken(app, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    await request(app).post('/api/cart/items').set('Authorization', `Bearer ${token}`).send({ dish_id: 'D0001', quantity: 1 });
    const prev = await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${token}`).send({});
    const confId = prev.body.confirmation_id;

    // Two place_order calls with one confirmation_id -> one order
    const [p1, p2] = await Promise.all([
      request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({ confirmation_id: confId }),
      request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({ confirmation_id: confId }),
    ]);
    const statuses = [p1.status, p2.status].sort();
    expect(statuses).toEqual([201, 409]);
    const created = p1.status === 201 ? p1.body : p2.body;
    const orderId = created.order_id;
    const t0 = currentNow.getTime();

    // Check status boundaries for D0001 (prep 10, eta 37)
    expect((await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${token}`)).body.status).toBe('PLACED');

    currentNow = new Date(t0 + 1 * 60 * 1000);
    expect((await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${token}`)).body.status).toBe('ACCEPTED');

    currentNow = new Date(t0 + 2 * 60 * 1000);
    expect((await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${token}`)).body.status).toBe('PREPARING');

    // Cancel fails from PREPARING
    const badCancel = await request(app).post(`/api/orders/${orderId}/cancel`).set('Authorization', `Bearer ${token}`);
    expect(badCancel.status).toBe(409);
    expect(badCancel.body.code).toBe('CANNOT_CANCEL');

    currentNow = new Date(t0 + 10 * 60 * 1000);
    expect((await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${token}`)).body.status).toBe('OUT_FOR_DELIVERY');

    currentNow = new Date(t0 + 37 * 60 * 1000);
    expect((await request(app).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${token}`)).body.status).toBe('DELIVERED');

    // Cancel succeeds while ACCEPTED
    currentNow = istTime(12, 0);
    await request(app).post('/api/cart/items').set('Authorization', `Bearer ${token}`).send({ dish_id: 'D0001', quantity: 1 });
    const prev2 = await request(app).post('/api/orders/preview').set('Authorization', `Bearer ${token}`).send({});
    const placed2 = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({ confirmation_id: prev2.body.confirmation_id });
    currentNow = new Date(istTime(12, 0).getTime() + 90 * 1000);
    const cancelled = await request(app).post(`/api/orders/${placed2.body.order_id}/cancel`).set('Authorization', `Bearer ${token}`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('CANCELLED');
    expect(cancelled.body.cancelled_at).toBeTruthy();

    // No description anywhere
    expect(JSON.stringify(cancelled.body)).not.toContain('description');
  });
});
