import { BaseLlm } from '@google/adk';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';
import { createConversationStore } from '../src/genie/conversationStore.js';
import {
  detectUserLanguage,
  isFollowUpEdit,
  isMostExpensiveQuery,
  parseMinPrice,
  parsePriceCap,
} from '../src/genie/guards.js';
import { createGeminiQuotaLimiter } from '../src/genie/quota.js';

function istTime(hour, minute = 0) {
  return new Date(Date.UTC(2026, 11, 26, hour, minute, 0) - (5 * 60 + 30) * 60 * 1000);
}

class MockLlm extends BaseLlm {
  constructor(steps) {
    super({ model: 'mock-5pm-fixes' });
    this.steps = [...steps];
  }
  async *generateContentAsync() {
    const next = this.steps.shift();
    if (next) yield next;
    else yield { content: { role: 'model', parts: [{ text: 'Safe reply.' }] } };
  }
  async connect() {}
}

function parseSse(raw) {
  const out = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const t = block.trim();
    if (!t || t.startsWith(':')) continue;
    let event = 'message';
    let data = '';
    for (const line of t.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (data) out.push({ event, data: JSON.parse(data) });
  }
  return out;
}

describe('5pm IST bug fixes (1-6)', () => {
  it('parsers: min_price never becomes max_price, detects follow-up edits, most expensive, and language', () => {
    expect(parsePriceCap('sabse mehenga dish jiska minimum price 400 ho')).toBeNull();
    expect(parsePriceCap('400 se upar dish dikhao')).toBeNull();
    expect(parseMinPrice('sabse mehenga dish jiska minimum price 400 ho')).toBe(400);
    expect(parseMinPrice('400 se upar dish dikhao')).toBe(400);
    expect(parseMinPrice('under 300')).toBeNull();

    expect(isMostExpensiveQuery('maximum price wali dish')).toBe(true);
    expect(isMostExpensiveQuery('sabse mehenga dish jiska minimum price 400 ho')).toBe(true);
    expect(isMostExpensiveQuery('something under 300')).toBe(false);

    expect(isFollowUpEdit('swap the paneer for something less spicy')).toBe(true);
    expect(isFollowUpEdit('10 more suggestions')).toBe(true);
    expect(isFollowUpEdit('sabse mehenga dish jiska minimum price 400 ho')).toBe(false);
    expect(isFollowUpEdit('maximum price wali dish')).toBe(false);

    expect(detectUserLanguage('jo 5 min me ajaye')).toBe('hinglish');
    expect(detectUserLanguage('find me a spicy dinner under 300')).toBe('en');
  });

  describe('end-to-end against PGlite + local MCP at 17:00 IST', () => {
    let pgClient;
    let db;
    let server;
    let baseUrl;
    let steps = [];

    beforeAll(async () => {
      pgClient = new PGlite();
      db = drizzle(pgClient, { schema });
      await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
      await seedDatabase(db, loadDatasetFromDisk());

      const now = () => istTime(17, 0);
      const config = loadConfig({ SKIP_OPEN_HOURS_CHECK: 'false' });
      const store = createConversationStore({ clock: now });
      const limiter = createGeminiQuotaLimiter({ db, rpmLimit: 100, dailyLimit: 100, userDailyLimit: 100, clock: now });
      const app1 = createApp(config, {
        db,
        clock: now,
        skipOpenHoursCheck: false,
        conversationStore: store,
        quotaLimiter: limiter,
        llmFactory: () => new MockLlm(steps),
      });
      await new Promise((r) => {
        server = app1.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${server.address().port}`;
          r();
        });
      });
      const app2 = createApp(config, {
        db,
        clock: now,
        skipOpenHoursCheck: false,
        mcpUrl: `${baseUrl}/mcp`,
        conversationStore: store,
        quotaLimiter: limiter,
        llmFactory: () => new MockLlm(steps),
      });
      server.removeAllListeners('request');
      server.on('request', app2);
    });

    afterAll(async () => {
      await new Promise((r) => server.close(r));
      await pgClient.close();
    });

    it('catalog supports optional min_price and sort=price_desc descending order', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      const res = await fetch(`${baseUrl}/api/restaurants?min_price=400&sort=price_desc&limit=5`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.total_dishes).toBeGreaterThan(0);

      const topPrices = body.restaurants.map((r) => r.dishes[0].price);
      for (const p of topPrices) {
        expect(p).toBeGreaterThanOrEqual(400);
      }
      // Descending order across top dish of each restaurant.
      for (let i = 1; i < topPrices.length; i += 1) {
        expect(topPrices[i - 1]).toBeGreaterThanOrEqual(topPrices[i]);
      }

      // min_price > max_price rejected with 400.
      const badRes = await fetch(`${baseUrl}/api/restaurants?min_price=500&max_price=200`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(badRes.status).toBe(400);
    });

    it('replaces false closed claim with active filter name in Hinglish, clears max_eta on new question, keeps allergies, and enforces min_price + price_desc', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      // Turn 1: "peanuts mat dalna, jo 5 min me ajaye" -> max_eta=5 + extraAllergen=peanut.
      // Model falsely replies "All restaurants are closed right now." at 17:00 IST!
      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'search_restaurants', args: { max_eta: 5 } } }] } },
        { content: { role: 'model', parts: [{ text: 'All restaurants are closed right now.' }] } },
      ];
      const r1 = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ message: 'peanuts mat dalna, jo 5 min me ajaye' }),
          })
        ).text()
      );
      const convId = r1.find((e) => e.event === 'conversation').data.conversation_id;
      const t1Reply = r1.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
      expect(t1Reply).not.toMatch(/all restaurants are closed/i);
      expect(t1Reply).toMatch(/5 min/i);
      expect(t1Reply).toMatch(/khule hain/i); // Hinglish reply!

      // Turn 2: new question "sabse mehenga dish jiska minimum price 400 ho"
      // -> max_eta=5 CLEARED, peanut allergy KEPT, min_price=400, max_price undefined, sort=price_desc!
      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'search_restaurants', args: { sort: 'price' } } }] } },
        { content: { role: 'model', parts: [{ text: 'Ye rahi sabse mehengi dishes.' }] } },
      ];
      const r2 = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              conversation_id: convId,
              message: 'sabse mehenga dish jiska minimum price 400 ho',
            }),
          })
        ).text()
      );
      const searchCall = r2.find((e) => e.event === 'tool_call' && e.data.name === 'search_restaurants').data.args;
      expect(searchCall.max_eta).toBeUndefined();
      expect(searchCall.max_price).toBeUndefined();
      expect(searchCall.min_price).toBe(400);
      expect(searchCall.sort).toBe('price_desc');
      expect(searchCall.exclude_allergens).toContain('peanut');
    });

    it('uses friendly Hinglish notice (never "Broadened search") when widening a search', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'search_restaurants', args: { query: 'biryani' } } }] } },
        { content: { role: 'model', parts: [{ functionCall: { name: 'search_restaurants', args: {} } }] } },
        { content: { role: 'model', parts: [{ text: 'Ye options mile hain.' }] } },
      ];
      const res = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ message: 'kuch biryani dikhao' }),
          })
        ).text()
      );
      const reply = res.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
      expect(reply).not.toMatch(/broadened search/i);
      expect(reply).toMatch(/wide kiya/i);
    });
  });
});
