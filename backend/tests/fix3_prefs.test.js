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
  parseEtaCap,
  parseSpicePreference,
  stripSpicyFromQuery,
} from '../src/genie/guards.js';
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

describe('Fix 3: spice, price, ETA preferences and broaden notices', () => {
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

  it('parses spice, negated spice phrases, ETA, and strips spicy from dish query', () => {
    expect(parseSpicePreference('something spicy under 300')).toEqual({
      minSpice: 3,
      clearMaxSpice: true,
    });
    expect(parseSpicePreference('swap the paneer for something less spicy')).toEqual({
      clearMinSpice: true,
    });
    expect(parseSpicePreference('not spicy please')).toEqual({
      clearMinSpice: true,
      maxSpice: 2,
    });
    expect(parseSpicePreference('not too spicy')).toEqual({
      clearMinSpice: true,
      maxSpice: 2,
    });

    expect(parseEtaCap('arrives in 30 minutes')).toBe(30);
    expect(parseEtaCap('under 25 mins')).toBe(25);
    expect(stripSpicyFromQuery('spicy')).toBeUndefined();
    expect(stripSpicyFromQuery('spicy paneer')).toBe('paneer');
  });

  it('forces min_spice 3 (not query:"spicy"), preserves caps across turns, clears on "less spicy", and notifies when broadened', async () => {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
    });
    const { token } = await tokRes.json();

    // Turn 1: "something spicy under 300 in 30 minutes" — model tries to loosen all 3 and sends query:"spicy".
    steps = [
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'search_restaurants',
                args: { query: 'spicy', min_spice: 1, max_price: 900, max_eta: 60 },
              },
            },
          ],
        },
      },
      { content: { role: 'model', parts: [{ text: 'Found spicy options.' }] } },
    ];
    const t1 = parseSse(
      await (
        await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ message: 'something spicy under 300 in 30 minutes' }),
        })
      ).text()
    );
    const convId = t1.find((e) => e.event === 'conversation').data.conversation_id;
    const call1 = t1.find((e) => e.event === 'tool_call').data.args;
    expect(call1.query).toBeUndefined();
    expect(call1.min_spice).toBe(3);
    expect(call1.max_price).toBe(300);
    expect(call1.max_eta).toBe(30);

    // Turn 2: "swap the paneer for something less spicy" -> clears min_spice, keeps max_price 300 and max_eta 30.
    // Model tries broadening query once (allowed with notice) and then a second time (blocked).
    steps = [
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'search_restaurants', args: { query: 'paneer', max_price: 900 } } }],
        },
      },
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'search_restaurants', args: { query: 'biryani' } } }],
        },
      },
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'search_restaurants', args: {} } }],
        },
      },
      { content: { role: 'model', parts: [{ text: 'Here are milder options.' }] } },
    ];
    const t2 = parseSse(
      await (
        await fetch(`${baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            message: 'swap the paneer for something less spicy',
            conversation_id: convId,
          }),
        })
      ).text()
    );
    const calls2 = t2.filter((e) => e.event === 'tool_call').map((e) => e.data.args);
    expect(calls2[0].min_spice).toBeUndefined();
    expect(calls2[0].max_price).toBe(300);
    expect(calls2[0].max_eta).toBe(30);
    // Second broaden was blocked, so only 2 search tool_calls ran.
    expect(calls2).toHaveLength(2);
    const reply2 = t2.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
    // Internal "Broadened search" wording must NOT be shown to users; friendly notice still mentions paneer.
    expect(reply2).not.toMatch(/broadened search/i);
    expect(reply2).toMatch(/widened your search/i);
    expect(reply2).toMatch(/paneer/i);
  });
});
