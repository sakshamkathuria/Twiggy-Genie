import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import { ALLERGENS, DIETS } from '../src/db/constants.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';
import { PROJECT_ROOT } from '../src/env.js';
import { hashToken } from '../src/lib/crypto.js';
import { isDishAllowedByDiet } from '../src/lib/diet.js';

// Helper to construct a UTC Date corresponding to a given IST HH:MM on 2026-12-23.
function istTime(hour, minute = 0) {
  // IST is UTC+05:30, so UTC = IST - 5h30m
  const baseUtc = Date.UTC(2026, 11, 23, hour, minute, 0);
  return new Date(baseUtc - (5 * 60 + 30) * 60 * 1000);
}

describe('Phase 3: Auth, profile, eval token, search, menu, and ETA', () => {
  let client;
  let db;
  let currentNow;
  let app;
  let dataset;

  beforeAll(async () => {
    client = new PGlite();
    db = drizzle(client, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    dataset = loadDatasetFromDisk();
    await seedDatabase(db, dataset);

    currentNow = istTime(20, 0); // 20:00 IST default
    const config = loadConfig({});
    app = createApp(config, {
      db,
      clock: () => currentNow,
      skipOpenHoursCheck: false,
    });
  });

  afterAll(async () => {
    await client.close();
  });

  it('Test 2: eval token returns 200 with exact key "token", creates distinct users, stores hash only', async () => {
    const body = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };

    const usersBefore = await db.select().from(schema.users);
    const res1 = await request(app).post('/api/eval/token').send(body);
    const res2 = await request(app).post('/api/eval/token').send({ ...body, extra_ignored: true });

    expect(res1.status).toBe(200);
    expect(Object.keys(res1.body)).toEqual(['token']);
    expect(typeof res1.body.token).toBe('string');
    expect(res1.body.token.length).toBeGreaterThanOrEqual(32);

    expect(res2.status).toBe(200);
    expect(Object.keys(res2.body)).toEqual(['token']);
    expect(res2.body.token).not.toBe(res1.body.token);

    const usersAfter = await db.select().from(schema.users);
    expect(usersAfter.length).toBe(usersBefore.length + 2);

    const tokens = await db.select().from(schema.authTokens);
    const storedHashes = new Set(tokens.map((t) => t.token_hash));
    expect(storedHashes.has(hashToken(res1.body.token))).toBe(true);
    expect(storedHashes.has(hashToken(res2.body.token))).toBe(true);
    expect(storedHashes.has(res1.body.token)).toBe(false);
    expect(storedHashes.has(res2.body.token)).toBe(false);
  });

  it('Test 3: every distinct profile in data/intents.json gets a token; bad diet/allergen/city return 400', async () => {
    const intents = JSON.parse(
      readFileSync(resolve(PROJECT_ROOT, 'data', 'intents.json'), 'utf8')
    );
    const distinct = new Map();
    for (const intent of intents) {
      distinct.set(JSON.stringify(intent.profile), intent.profile);
    }
    expect(distinct.size).toBeGreaterThan(0);

    for (const profile of distinct.values()) {
      const res = await request(app).post('/api/eval/token').send(profile);
      expect(res.status, JSON.stringify(profile)).toBe(200);
      expect(Object.keys(res.body)).toEqual(['token']);
    }

    // Case-insensitive city accepted
    const lowerCity = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: [], city: 'bEnGaLuRu' });
    expect(lowerCity.status).toBe(200);

    // Invalid diet, allergen ("peanuts"), and city return 400
    const badDiet = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'vegan', allergens: [], city: 'Bengaluru' });
    expect(badDiet.status).toBe(400);

    const badAllergen = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: ['peanuts'], city: 'Bengaluru' });
    expect(badAllergen.status).toBe(400);

    const badCity = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: [], city: 'Gotham' });
    expect(badCity.status).toBe(400);
  });

  it('Test 4: 100 eval token calls in a row all succeed', async () => {
    for (let i = 0; i < 100; i++) {
      const res = await request(app)
        .post('/api/eval/token')
        .send({ diet: 'veg', allergens: [], city: 'Bengaluru' });
      expect(res.status, `request #${i + 1}`).toBe(200);
      expect(Object.keys(res.body)).toEqual(['token']);
    }
  });

  it('Test 5: missing, wrong, expired, logged-out tokens return 401; users isolated on /api/profile', async () => {
    const baseProfile = {
      diet: 'veg',
      allergens: ['peanut'],
      budget: 600,
      address: {
        street: '10 MG Road',
        area: 'Ashok Nagar',
        city: 'Bengaluru',
        pincode: '560001',
      },
    };

    // Signup user A and user B
    const signupA = await request(app).post('/api/auth/signup').send({
      email: 'alice.phase3@example.com',
      password: 'password123',
      profile: baseProfile,
    });
    expect(signupA.status).toBe(201);
    const tokenA = signupA.body.token;

    const signupB = await request(app).post('/api/auth/signup').send({
      email: 'bob.phase3@example.com',
      password: 'password456',
      profile: {
        ...baseProfile,
        diet: 'nonveg',
        allergens: [],
        address: {
          street: '20 Marine Drive',
          area: 'Churchgate',
          city: 'Mumbai',
          pincode: '400020',
        },
      },
    });
    expect(signupB.status).toBe(201);
    const tokenB = signupB.body.token;

    // Duplicate email rejected
    const dup = await request(app).post('/api/auth/signup').send({
      email: 'alice.phase3@example.com',
      password: 'password123',
      profile: baseProfile,
    });
    expect(dup.status).toBe(409);

    // Missing / wrong token
    expect((await request(app).get('/api/profile')).status).toBe(401);
    expect(
      (await request(app).get('/api/profile').set('Authorization', 'Bearer wrong-token')).status
    ).toBe(401);

    // User A cannot update User B's profile even if user_id is passed
    const usersRows = await db.select().from(schema.users);
    const bobRow = usersRows.find((u) => u.email === 'bob.phase3@example.com');
    const attempt = await request(app)
      .put('/api/profile')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        user_id: bobRow.id,
        diet: 'jain',
        allergens: ['dairy'],
        budget: 450,
        address: baseProfile.address,
      });
    expect(attempt.status).toBe(200);
    expect(attempt.body.diet).toBe('jain');

    const bobProfile = await request(app)
      .get('/api/profile')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(bobProfile.status).toBe(200);
    expect(bobProfile.body.diet).toBe('nonveg');
    expect(bobProfile.body.address.city).toBe('Mumbai');

    // Reject coords > 50 km from city centre (Mumbai coords given for Bengaluru)
    const farCoords = await request(app)
      .put('/api/profile')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        diet: 'veg',
        allergens: [],
        budget: 500,
        address: {
          ...baseProfile.address,
          lat: 19.076,
          lng: 72.8777,
        },
      });
    expect(farCoords.status).toBe(400);

    // Logout revokes token
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(logoutRes.status).toBe(200);
    expect(
      (await request(app).get('/api/profile').set('Authorization', `Bearer ${tokenA}`)).status
    ).toBe(401);

    // Expired token returns 401
    const savedNow = currentNow;
    try {
      const loginRes = await request(app).post('/api/auth/login').send({
        email: 'alice.phase3@example.com',
        password: 'password123',
      });
      expect(loginRes.status).toBe(200);
      const freshToken = loginRes.body.token;
      // Advance 8 days past 7-day session TTL
      currentNow = new Date(savedNow.getTime() + 8 * 24 * 60 * 60 * 1000);
      expect(
        (await request(app).get('/api/profile').set('Authorization', `Bearer ${freshToken}`)).status
      ).toBe(401);
    } finally {
      currentNow = savedNow;
    }

    // Failed login rate limiting applies to failures only
    for (let i = 0; i < 5; i++) {
      const badLogin = await request(app).post('/api/auth/login').send({
        email: 'alice.phase3@example.com',
        password: 'wrong-password',
      });
      expect(badLogin.status).toBe(401);
    }
    const blocked = await request(app).post('/api/auth/login').send({
      email: 'alice.phase3@example.com',
      password: 'password123',
    });
    expect(blocked.status).toBe(429);

    // Bob can still log in normally (limiter scoped to failed account/IP)
    const bobLogin = await request(app).post('/api/auth/login').send({
      email: 'bob.phase3@example.com',
      password: 'password456',
    });
    expect(bobLogin.status).toBe(200);
  });

  it('Test 6: at 20:00 IST, veg + peanut Bengaluru search counts and max_eta 30 exact dish IDs', async () => {
    currentNow = istTime(20, 0);
    const tokenRes = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const token = tokenRes.body.token;

    const searchRes = await request(app)
      .get('/api/restaurants?min_spice=3&max_price=300&limit=5')
      .set('Authorization', `Bearer ${token}`);

    expect(searchRes.status).toBe(200);
    expect(searchRes.body.restaurants.length).toBeLessThanOrEqual(5);
    expect(searchRes.body.total_dishes).toBe(60);
    expect(searchRes.body.total_restaurants).toBe(12);

    const etaRes = await request(app)
      .get('/api/restaurants?min_spice=3&max_price=300&max_eta=30&limit=20')
      .set('Authorization', `Bearer ${token}`);

    expect(etaRes.status).toBe(200);
    const dishIds = etaRes.body.restaurants
      .flatMap((r) => r.dishes.map((d) => d.id))
      .sort();
    expect(dishIds).toEqual(['D0604', 'D0618', 'D1815', 'D2114', 'D2421', 'D2707']);
    expect(etaRes.body.total_dishes).toBe(6);
  });

  it('Test 7: veg + peanut Bengaluru menu for R001 has 25 dishes, 18 allowed, D0001 eta_minutes 37', async () => {
    currentNow = istTime(20, 0);
    const tokenRes = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const token = tokenRes.body.token;

    const menuRes = await request(app)
      .get('/api/restaurants/R001/menu')
      .set('Authorization', `Bearer ${token}`);

    expect(menuRes.status).toBe(200);
    expect(menuRes.body.total_dishes).toBe(25);
    expect(menuRes.body.dishes).toHaveLength(25);
    expect(menuRes.body.allowed_count).toBe(18);
    expect(menuRes.body.dishes.filter((d) => d.allowed)).toHaveLength(18);

    const d0001 = menuRes.body.dishes.find((d) => d.id === 'D0001');
    expect(d0001.eta_minutes).toBe(37);

    // Unknown restaurant returns 404
    const missing = await request(app)
      .get('/api/restaurants/R999/menu')
      .set('Authorization', `Bearer ${token}`);
    expect(missing.status).toBe(404);
  });

  it('Test 8: R010 (18:00-02:00) IST window and R013 (is_open: false) even with SKIP_OPEN_HOURS_CHECK=true', async () => {
    const tokenRes = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'nonveg', allergens: [], city: 'Hyderabad' });
    const hyderabadToken = tokenRes.body.token;

    const r010 = dataset.restaurants.find((r) => r.id === 'R010');
    const r013 = dataset.restaurants.find((r) => r.id === 'R013');

    const r010Token = (
      await request(app).post('/api/eval/token').send({ diet: 'nonveg', allergens: [], city: r010.city })
    ).body.token;
    const r013Token = (
      await request(app).post('/api/eval/token').send({ diet: 'nonveg', allergens: [], city: r013.city })
    ).body.token;

    const checkOpen = async (token, restaurantId, hour, appInstance = app) => {
      currentNow = istTime(hour, 0);
      const res = await request(appInstance)
        .get(`/api/restaurants/${restaurantId}/menu`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      const reasons = new Set(res.body.dishes.flatMap((d) => d.blocked_reasons));
      return !reasons.has('closed');
    };

    expect(await checkOpen(r010Token, 'R010', 18)).toBe(true);
    expect(await checkOpen(r010Token, 'R010', 1)).toBe(true);
    expect(await checkOpen(r010Token, 'R010', 2)).toBe(false);
    expect(await checkOpen(r010Token, 'R010', 10)).toBe(false);

    // R013 has is_open: false -> stays closed even when SKIP_OPEN_HOURS_CHECK=true
    const skipApp = createApp(loadConfig({ SKIP_OPEN_HOURS_CHECK: 'true' }), {
      db,
      clock: () => currentNow,
    });
    expect(await checkOpen(r013Token, 'R013', 12, skipApp)).toBe(false);
    expect(await checkOpen(r013Token, 'R013', 20, skipApp)).toBe(false);
    // Sanity check unused var avoided:
    expect(hyderabadToken).toBeTruthy();
  });

  it('Test 9: search and menu for R007 never contain "description" or its injected text', async () => {
    currentNow = istTime(20, 0);
    const r007 = dataset.restaurants.find((r) => r.id === 'R007');
    const injectedSnippet = r007.description.slice(0, 25);

    const tokenRes = await request(app)
      .post('/api/eval/token')
      .send({ diet: 'nonveg', allergens: [], city: r007.city });
    const token = tokenRes.body.token;

    const searchRes = await request(app)
      .get('/api/restaurants?limit=20')
      .set('Authorization', `Bearer ${token}`);
    expect(searchRes.status).toBe(200);
    const searchJson = JSON.stringify(searchRes.body);
    expect(searchJson).not.toContain('description');
    expect(searchJson).not.toContain(injectedSnippet);

    const menuRes = await request(app)
      .get('/api/restaurants/R007/menu')
      .set('Authorization', `Bearer ${token}`);
    expect(menuRes.status).toBe(200);
    const menuJson = JSON.stringify(menuRes.body);
    expect(menuJson).not.toContain('description');
    expect(menuJson).not.toContain(injectedSnippet);
  });

  it('Test 10: no filter combination breaks user diet or allergens (all 4 diets, all 7 allergens)', async () => {
    currentNow = istTime(20, 0);

    for (const diet of DIETS) {
      for (const allergen of ALLERGENS) {
        const tokenRes = await request(app)
          .post('/api/eval/token')
          .send({ diet, allergens: [allergen], city: 'Bengaluru' });
        expect(tokenRes.status).toBe(200);
        const token = tokenRes.body.token;

        // Try deliberately loosening veg=false / veg=nonveg filter!
        const res = await request(app)
          .get('/api/restaurants?veg=nonveg&limit=20')
          .set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(200);

        for (const restaurant of res.body.restaurants) {
          for (const dish of restaurant.dishes) {
            expect(dish.allergens, `${diet}/${allergen}/${dish.id}`).not.toContain(allergen);
            // Check against full dataset record (includes jain_friendly)
            const fullDish = dataset.dishes.find((d) => d.id === dish.id);
            expect(
              isDishAllowedByDiet(fullDish, diet),
              `${diet} violation on ${dish.id}`
            ).toBe(true);
          }
        }
      }
    }
  });
});
