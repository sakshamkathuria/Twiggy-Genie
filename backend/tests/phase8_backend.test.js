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
import { createGeminiQuotaLimiter } from '../src/genie/quota.js';

function istTime(hour, minute = 0) {
  const baseUtc = Date.UTC(2026, 11, 25, hour, minute, 0);
  return new Date(baseUtc - (5 * 60 + 30) * 60 * 1000);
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

class MockLlm extends BaseLlm {
  constructor(steps) {
    super({ model: 'mock' });
    this.steps = [...steps];
  }
  async *generateContentAsync() {
    const next = this.steps.shift();
    if (next) yield next;
    else yield { content: { role: 'model', parts: [{ text: 'Done.' }] } };
  }
  async connect() {}
}

describe('Phase 8 backend: order SSE stream isolation, recent orders, cancel-mcp, and approval_id gate', () => {
  let pgClient;
  let db;
  let server;
  let baseUrl;
  let steps;

  beforeAll(async () => {
    pgClient = new PGlite();
    db = drizzle(pgClient, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    await seedDatabase(db, loadDatasetFromDisk());
    steps = [];

    const now = () => istTime(12, 0);
    const config = loadConfig({});
    const store = createConversationStore({ clock: now });
    const limiter = createGeminiQuotaLimiter({ db, rpmLimit: 100, dailyLimit: 100, userDailyLimit: 100, clock: now });

    const app = createApp(config, {
      db,
      clock: now,
      conversationStore: store,
      quotaLimiter: limiter,
      llmFactory: () => new MockLlm(steps),
    });
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
    const appWithUrl = createApp(config, {
      db,
      clock: now,
      mcpUrl: `${baseUrl}/mcp`,
      conversationStore: store,
      quotaLimiter: limiter,
      statusPollMs: 50,
      llmFactory: () => new MockLlm(steps),
    });
    server.removeAllListeners('request');
    server.on('request', appWithUrl);
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await pgClient.close();
  });

  it('streams only the owner order, returns 404 to another user, lists recent orders, and cancels via MCP', async () => {
    const tokenA = (
      await (
        await fetch(`${baseUrl}/api/eval/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru' }),
        })
      ).json()
    ).token;
    const tokenB = (
      await (
        await fetch(`${baseUrl}/api/eval/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru' }),
        })
      ).json()
    ).token;

    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    const prev = await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({}),
      })
    ).json();
    const order = await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ confirmation_id: prev.confirmation_id }),
      })
    ).json();

    // User B gets 404 on User A's stream and does not see it in recent orders.
    const bStream = await fetch(`${baseUrl}/api/orders/${order.order_id}/stream`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(bStream.status).toBe(404);

    const bOrders = await (
      await fetch(`${baseUrl}/api/orders`, { headers: { Authorization: `Bearer ${tokenB}` } })
    ).json();
    expect(bOrders.orders).toEqual([]);

    // User A sees order in recent orders and cancels via MCP route.
    const aOrders = await (
      await fetch(`${baseUrl}/api/orders`, { headers: { Authorization: `Bearer ${tokenA}` } })
    ).json();
    expect(aOrders.orders[0].order_id).toBe(order.order_id);

    const cancelRes = await fetch(`${baseUrl}/api/orders/${order.order_id}/cancel-mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(cancelRes.status).toBe(200);
    const cancelled = await cancelRes.json();
    expect(cancelled.status).toBe('CANCELLED');

    // Terminal order stream emits once and closes cleanly.
    const aStreamRes = await fetch(`${baseUrl}/api/orders/${order.order_id}/stream`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(aStreamRes.status).toBe(200);
    const events = parseSse(await aStreamRes.text());
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('order');
    expect(events[0].data.status).toBe('CANCELLED');
  });

  it('rejects stale approval_id and clears pending approval when cart changes via REST', async () => {
    const token = (
      await (
        await fetch(`${baseUrl}/api/eval/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru' }),
        })
      ).json()
    ).token;

    steps = [
      { content: { role: 'model', parts: [{ functionCall: { name: 'get_menu', args: { restaurant_id: 'R001' } } }] } },
      { content: { role: 'model', parts: [{ functionCall: { name: 'add_to_cart', args: { dish_id: 'D0001', quantity: 1 } } }] } },
      { content: { role: 'model', parts: [{ functionCall: { name: 'preview_order', args: {} } }] } },
      { content: { role: 'model', parts: [{ text: 'Confirm?' }] } },
    ];
    const t1 = parseSse(
      await (
        await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ message: 'order D0001 from R001' }),
        })
      ).text()
    );
    const convId = t1.find((e) => e.event === 'conversation').data.conversation_id;
    const prevEvent = t1.find((e) => e.event === 'preview').data;
    expect(prevEvent.address.city).toBe('Bengaluru');

    // Wrong approval_id is rejected with STALE_APPROVAL (0 LLM calls, no order).
    const stale = parseSse(
      await (
        await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            message: 'yes',
            conversation_id: convId,
            approval_id: '00000000-0000-0000-0000-000000000000',
          }),
        })
      ).text()
    );
    expect(stale.find((e) => e.event === 'error').data.code).toBe('STALE_APPROVAL');
    expect(stale.some((e) => e.event === 'order')).toBe(false);

    // Cart edit via REST cancels pending approval.
    await fetch(`${baseUrl}/api/cart/items/D0001`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ quantity: 2 }),
    });
    const afterCartEdit = parseSse(
      await (
        await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            message: 'yes',
            conversation_id: convId,
            approval_id: prevEvent.confirmation_id,
          }),
        })
      ).text()
    );
    expect(afterCartEdit.find((e) => e.event === 'error').data.code).toBe('STALE_APPROVAL');
    expect(afterCartEdit.some((e) => e.event === 'order')).toBe(false);
  });
});
