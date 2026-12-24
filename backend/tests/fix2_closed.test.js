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

describe('Fix 2: closed_matches at 01:36 IST and stopping repeat searches', () => {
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

    const config = loadConfig({});
    const now = () => istTime(1, 36);
    const store = createConversationStore({ clock: now });
    const limiter = createGeminiQuotaLimiter({ db, rpmLimit: 100, dailyLimit: 100, userDailyLimit: 100, clock: now });

    const app = createApp(config, {
      db,
      clock: now,
      skipOpenHoursCheck: false,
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
      skipOpenHoursCheck: false,
      mcpUrl: `${baseUrl}/mcp`,
      conversationStore: store,
      quotaLimiter: limiter,
      llmFactory: () => new MockLlm(steps),
    });
    server.removeAllListeners('request');
    server.on('request', appWithUrl);
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await pgClient.close();
  });

  it('at 01:36 IST returns 0 open, 60 dishes in 12 closed restaurants (next open 10:00 IST), excludes is_open=false', async () => {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
    });
    const { token } = await tokRes.json();

    const searchRes = await fetch(
      `${baseUrl}/api/restaurants?min_spice=3&max_price=300&limit=5`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(searchRes.status).toBe(200);
    const body = await searchRes.json();
    expect(body.total_restaurants).toBe(0);
    expect(body.total_dishes).toBe(0);
    expect(body.closed_matches).toEqual({
      restaurants: 12,
      dishes: 60,
      next_open_at: '10:00 IST',
    });

    // R013 (is_open=false) must never be counted in closed_matches.
    const r013Res = await fetch(
      `${baseUrl}/api/restaurants?restaurant_name=Spice%20Junction%2013`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const r013Body = await r013Res.json();
    expect(r013Body.total_restaurants).toBe(0);
    expect(r013Body.closed_matches).toBeUndefined();
  });

  it('Genie performs only 1 search and at most 2 model calls when matches are closed by hours', async () => {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
    });
    const { token } = await tokRes.json();

    steps = [
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'search_restaurants', args: { min_spice: 3, max_price: 300 } } }],
        },
      },
      {
        content: {
          role: 'model',
          parts: [{ text: 'Matching restaurants are currently closed and open at 10:00 IST.' }],
        },
      },
    ];

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'something spicy under 300' }),
    });
    const events = parseSse(await res.text());
    const toolCalls = events.filter((e) => e.event === 'tool_call' && e.data.name === 'search_restaurants');
    expect(toolCalls).toHaveLength(1);
    const closedEvent = events.find((e) => e.event === 'closed');
    expect(closedEvent?.data).toEqual({
      restaurants: 12,
      dishes: 60,
      next_open_at: '10:00 IST',
    });
    const allText = events.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
    expect(allText).toContain('10:00 IST');
    const doneEvent = events.find((e) => e.event === 'done');
    expect(doneEvent?.data.llm_calls).toBeLessThanOrEqual(2);
  });

  it('blocks a repeat search_restaurants call in the same turn after closed_matches is found', async () => {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
    });
    const { token } = await tokRes.json();

    steps = [
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'search_restaurants', args: { min_spice: 3, max_price: 300 } } }],
        },
      },
      // Second call tries to search again — code must block it!
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'search_restaurants', args: { max_price: 500 } } }],
        },
      },
      {
        content: {
          role: 'model',
          parts: [{ text: 'All matching places open at 10:00 IST.' }],
        },
      },
    ];

    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'something spicy under 300' }),
    });
    const events = parseSse(await res.text());
    const toolCalls = events.filter((e) => e.event === 'tool_call' && e.data.name === 'search_restaurants');
    expect(toolCalls).toHaveLength(1);
    const closedEvent = events.find((e) => e.event === 'closed');
    expect(closedEvent?.data?.next_open_at).toBe('10:00 IST');
  });
});
