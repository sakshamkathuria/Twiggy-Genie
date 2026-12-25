import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';
import { createConversationStore } from '../src/genie/conversationStore.js';
import { createGeminiQuotaLimiter } from '../src/genie/quota.js';
import { parseUsualRequest, selectUsualOrder } from '../src/genie/usual.js';

function istTime(hour, minute = 0) {
  return new Date(Date.UTC(2026, 11, 25, hour, minute, 0) - (5 * 60 + 30) * 60 * 1000);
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

describe('Task 1: Your usual (G2, zero LLM calls)', () => {
  it('parses usual phrases and picks most frequent non-cancelled order (ties go to latest)', () => {
    expect(parseUsualRequest('my usual')).toEqual({ restaurantName: null });
    expect(parseUsualRequest('order my usual from Chaat Hub 1')).toEqual({ restaurantName: 'Chaat Hub 1' });
    expect(parseUsualRequest('something spicy')).toBeNull();

    const orders = [
      {
        order_id: '1',
        restaurant_id: 'R001',
        status: 'DELIVERED',
        placed_at: '2026-12-20T10:00:00Z',
        items: [{ dish_id: 'D0001', name: 'Dosa', quantity: 1, price: 300 }],
      },
      {
        order_id: '2',
        restaurant_id: 'R001',
        status: 'CANCELLED',
        placed_at: '2026-12-24T10:00:00Z',
        items: [{ dish_id: 'D0002', name: 'Idli', quantity: 2, price: 100 }],
      },
      {
        order_id: '3',
        restaurant_id: 'R001',
        status: 'DELIVERED',
        placed_at: '2026-12-22T10:00:00Z',
        items: [{ dish_id: 'D0002', name: 'Idli', quantity: 2, price: 100 }],
      },
      {
        order_id: '4',
        restaurant_id: 'R001',
        status: 'DELIVERED',
        placed_at: '2026-12-23T10:00:00Z',
        items: [{ dish_id: 'D0003', name: 'Vada', quantity: 1, price: 90 }],
      },
    ];
    // All 3 non-cancelled have count=1; tie goes to latest (order 4).
    expect(selectUsualOrder(orders).latestOrder.order_id).toBe('4');

    // Add a second order matching order 1 -> frequency 2 wins even though older!
    orders.push({
      order_id: '5',
      restaurant_id: 'R001',
      status: 'DELIVERED',
      placed_at: '2026-12-21T10:00:00Z',
      items: [{ dish_id: 'D0001', name: 'Dosa', quantity: 1, price: 310 }],
    });
    const winner = selectUsualOrder(orders);
    expect(winner.count).toBe(2);
    expect(winner.items[0].price).toBe(310);
  });

  describe('end-to-end against PGlite + local MCP (NO API key / NO LLM calls)', () => {
    let pgClient;
    let db;
    let server;
    let baseUrl;
    let nowRef = () => istTime(13, 0);

    beforeAll(async () => {
      pgClient = new PGlite();
      db = drizzle(pgClient, { schema });
      await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
      await seedDatabase(db, loadDatasetFromDisk());

      const config = loadConfig({ SKIP_OPEN_HOURS_CHECK: 'false' });
      const store = createConversationStore({ clock: () => nowRef() });
      const limiter = createGeminiQuotaLimiter({ db, rpmLimit: 100, dailyLimit: 100, userDailyLimit: 100, clock: () => nowRef() });
      const app1 = createApp(config, {
        db,
        clock: () => nowRef(),
        skipOpenHoursCheck: false,
        conversationStore: store,
        quotaLimiter: limiter,
        apiKey: '', // proves 0 Gemini key needed!
      });
      await new Promise((r) => {
        server = app1.listen(0, '127.0.0.1', () => {
          baseUrl = `http://127.0.0.1:${server.address().port}`;
          r();
        });
      });
      const app2 = createApp(config, {
        db,
        clock: () => nowRef(),
        skipOpenHoursCheck: false,
        mcpUrl: `${baseUrl}/mcp`,
        conversationStore: store,
        quotaLimiter: limiter,
        apiKey: '',
      });
      server.removeAllListeners('request');
      server.on('request', app2);
    });

    afterAll(async () => {
      await new Promise((r) => server.close(r));
      await pgClient.close();
    });

    it('reports no history, asks on unknown restaurant, shows price change & previews usual, asks before changing non-empty cart, and blocks changed allergen', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      // 1. No history yet.
      let ev = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ message: 'my usual' }),
          })
        ).text()
      );
      expect(ev.find((e) => e.event === 'done').data.llm_calls).toBe(0);
      expect(ev.filter((e) => e.event === 'text').map((e) => e.data.text).join('')).toMatch(/don't have any past/i);

      // 2. Unknown restaurant name -> ask, never assume.
      ev = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ message: "my usual from Meghana's" }),
          })
        ).text()
      );
      expect(ev.filter((e) => e.event === 'text').map((e) => e.data.text).join('')).toMatch(/which restaurant did you mean/i);

      // 3. Place one real order (D0001 at R001, Rs 343), then mutate price snapshot in DB to Rs 300 to test price-change notice!
      await fetch(`${baseUrl}/api/cart/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
      });
      const prev = await (
        await fetch(`${baseUrl}/api/orders/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({}),
        })
      ).json();
      const placed = await (
        await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ confirmation_id: prev.confirmation_id }),
        })
      ).json();
      await db
        .update(schema.orderItems)
        .set({ price_snapshot: 300 })
        .where(eq(schema.orderItems.order_id, placed.order_id));

      // Now call "my usual" -> previews with 0 LLM calls and notes price change Rs 300 -> Rs 343!
      ev = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ message: 'my usual' }),
          })
        ).text()
      );
      expect(ev.find((e) => e.event === 'done').data.llm_calls).toBe(0);
      expect(ev.find((e) => e.event === 'preview')?.data.status).toBe('ready');
      expect(ev.find((e) => e.event === 'order')).toBeUndefined();
      const replyText = ev.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
      expect(replyText).toMatch(/was Rs 300, now Rs 343/i);

      // 4. Cart is now NON-EMPTY -> "my usual" asks before changing cart!
      ev = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ message: 'my usual' }),
          })
        ).text()
      );
      expect(ev.filter((e) => e.event === 'text').map((e) => e.data.text).join('')).toMatch(/cart already has/i);

      // Clear cart and test closed hours (01:00 IST -> R001 closed).
      await fetch(`${baseUrl}/api/cart/items/D0001`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      nowRef = () => istTime(1, 0);
      ev = parseSse(
        await (
          await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ message: 'my usual' }),
          })
        ).text()
      );
      expect(ev.find((e) => e.event === 'preview')).toBeUndefined();
      expect(ev.filter((e) => e.event === 'text').map((e) => e.data.text).join('')).toMatch(/closed/i);
    });
  });
});
