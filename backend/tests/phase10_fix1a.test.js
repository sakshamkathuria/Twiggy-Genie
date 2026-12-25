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
import { isClearOrderFoodRequest, parseRequestedPeopleCount } from '../src/genie/guards.js';
import { createGeminiQuotaLimiter } from '../src/genie/quota.js';

class MockLlm extends BaseLlm {
  constructor(steps) {
    super({ model: 'mock-p10-1a' });
    this.steps = [...steps];
  }
  async *generateContentAsync() {
    const next = this.steps.shift();
    if (next) yield next;
    else yield { content: { role: 'model', parts: [{ text: 'Added.' }] } };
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

describe('Phase 10 Task 1A: code-side preview_order guard', () => {
  it('classifies clear order requests vs cart edits, vague prompts, and questions', () => {
    expect(isClearOrderFoodRequest('order something spicy under 300')).toBe(true);
    expect(isClearOrderFoodRequest('chicken biryani for two')).toBe(true);
    expect(isClearOrderFoodRequest('get me a light jain lunch')).toBe(true);
    expect(isClearOrderFoodRequest('order 10 paneer biryanis for the office')).toBe(true);

    expect(isClearOrderFoodRequest('add Mysore Masala Dosa to my cart')).toBe(false);
    expect(isClearOrderFoodRequest('make it two')).toBe(false);
    expect(isClearOrderFoodRequest('swap the paneer for something less spicy')).toBe(false);
    expect(isClearOrderFoodRequest('remove the dosa')).toBe(false);
    expect(isClearOrderFoodRequest('something nice')).toBe(false);
    expect(isClearOrderFoodRequest('show me veg restaurants')).toBe(false);
    expect(isClearOrderFoodRequest('what do you recommend?')).toBe(false);

    expect(parseRequestedPeopleCount('chicken biryani for two')).toBe(2);
    expect(parseRequestedPeopleCount('dinner for 4 people')).toBe(4);
    expect(parseRequestedPeopleCount('spicy food under 300')).toBeNull();
  });

  describe('runtime behaviour against PGlite + local MCP', () => {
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

      const config = loadConfig({ SKIP_OPEN_HOURS_CHECK: 'true' });
      const store = createConversationStore();
      const limiter = createGeminiQuotaLimiter({ db, rpmLimit: 100, dailyLimit: 100, userDailyLimit: 100 });
      const app1 = createApp(config, {
        db,
        skipOpenHoursCheck: true,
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
        skipOpenHoursCheck: true,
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

    it('auto-calls preview_order with stored price cap when clear order added to empty cart and model forgot preview', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      // D2714 (Pav Bhaji Large, Rs 92) is veg peanut-free in Bengaluru; look it up first.
      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'get_menu', args: { restaurant_id: 'R109' } } }] } },
        { content: { role: 'model', parts: [{ functionCall: { name: 'add_to_cart', args: { dish_id: 'D2714', quantity: 1 } } }] } },
        { content: { role: 'model', parts: [{ text: 'I added Pav Bhaji (Large) for you.' }] } },
      ];
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'order Pav Bhaji under 300 for two' }),
      });
      const events = parseSse(await res.text());
      const previewEv = events.find((e) => e.event === 'preview');
      expect(previewEv).toBeDefined();
      expect(previewEv.data.status).toBe('ready');
      expect(previewEv.data.max_total).toBe(300);
      expect(events.find((e) => e.event === 'order')).toBeUndefined();

      const reply = events.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
      expect(reply).toMatch(/Quantity check:.*you asked for 2/i);
    });

    it('does NOT auto-preview for plain cart edits ("add X to my cart") or when cart was non-empty', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      // Plain cart edit: must NOT trigger auto-preview.
      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'get_menu', args: { restaurant_id: 'R109' } } }] } },
        { content: { role: 'model', parts: [{ functionCall: { name: 'add_to_cart', args: { dish_id: 'D2714', quantity: 1 } } }] } },
        { content: { role: 'model', parts: [{ text: 'Added Pav Bhaji to your cart.' }] } },
      ];
      const res1 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'add Pav Bhaji to my cart' }),
      });
      const ev1 = parseSse(await res1.text());
      expect(ev1.find((e) => e.event === 'preview')).toBeUndefined();

      // Second turn: cart is now NON-EMPTY at start of turn, so even a clear order must NOT auto-preview.
      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'add_to_cart', args: { dish_id: 'D2714', quantity: 1 } } }] } },
        { content: { role: 'model', parts: [{ text: 'Added another Pav Bhaji.' }] } },
      ];
      const res2 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'order another Pav Bhaji' }),
      });
      const ev2 = parseSse(await res2.text());
      expect(ev2.find((e) => e.event === 'preview')).toBeUndefined();
    });

    it('reports clearly when auto-preview fails (e.g. price cap exceeded)', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'get_menu', args: { restaurant_id: 'R109' } } }] } },
        { content: { role: 'model', parts: [{ functionCall: { name: 'add_to_cart', args: { dish_id: 'D2714', quantity: 4 } } }] } },
        { content: { role: 'model', parts: [{ text: 'Added 4x Pav Bhaji.' }] } },
      ];
      // 4 x 92 = 368 > 200 cap!
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'order Pav Bhaji under 200' }),
      });
      const ev = parseSse(await res.text());
      expect(ev.find((e) => e.event === 'preview')).toBeUndefined();
      const reply = ev.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
      expect(reply).toMatch(/could not create an order preview/i);
    });
  });
});
