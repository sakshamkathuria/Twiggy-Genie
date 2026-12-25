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
  detectConfirmedConflictForMessage,
  formatConfirmedConflictMessage,
} from '../src/genie/guards.js';
import { createGeminiQuotaLimiter } from '../src/genie/quota.js';

class MockLlm extends BaseLlm {
  constructor(steps) {
    super({ model: 'mock-p10-1b' });
    this.steps = [...steps];
  }
  async *generateContentAsync() {
    const next = this.steps.shift();
    if (next) yield next;
    else yield { content: { role: 'model', parts: [{ text: 'Here are some other options.' }] } };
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

describe('Phase 10 Task 1B: confirmed allergen/diet conflict notice', () => {
  it('detects only confirmed conflicts and never guesses on price, city, or negated allergen statements', () => {
    const eggAllergy = detectConfirmedConflictForMessage(
      'egg fried rice please',
      { diet: 'nonveg', allergens: ['egg'] },
      new Set(),
      null
    );
    expect(eggAllergy).toEqual({ kind: 'allergen', value: 'egg', source: 'profile' });
    expect(formatConfirmedConflictMessage(eggAllergy)).toBe(
      "I can't offer that because your profile lists an egg allergy."
    );

    const shellfish = detectConfirmedConflictForMessage(
      'I want prawn curry',
      { diet: 'nonveg', allergens: ['shellfish'] },
      new Set(),
      null
    );
    expect(shellfish).toEqual({ kind: 'allergen', value: 'shellfish', source: 'profile' });

    const vegMeat = detectConfirmedConflictForMessage(
      'chicken biryani for two',
      { diet: 'veg', allergens: [] },
      new Set(),
      null
    );
    expect(vegMeat).toEqual({ kind: 'diet', value: 'veg', source: 'profile' });

    // Price / city miss: must NOT guess an allergy or diet conflict.
    expect(
      detectConfirmedConflictForMessage(
        'a dessert under 150',
        { diet: 'veg', allergens: ['tree_nut'] },
        new Set(),
        null
      )
    ).toBeNull();

    // Negated statement: "no peanuts" is NOT requesting peanuts.
    expect(
      detectConfirmedConflictForMessage(
        'something spicy, no peanuts',
        { diet: 'veg', allergens: ['peanut'] },
        new Set(),
        null
      )
    ).toBeNull();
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

    it('names profile egg allergy when egg fried rice returns 0 matches', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'nonveg', allergens: ['egg'], city: 'Mumbai' }),
      });
      const { token } = await tokRes.json();

      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'search_restaurants', args: { query: 'egg fried rice' } } }] } },
        { content: { role: 'model', parts: [{ text: 'I found Veg Manchurian instead.' }] } },
      ];
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'egg fried rice please' }),
      });
      const reply = parseSse(await res.text())
        .filter((e) => e.event === 'text')
        .map((e) => e.data.text)
        .join('');
      expect(reply).toContain("your profile lists an egg allergy");
      expect(reply).toContain("instead.\n\nI can't offer that because your profile lists an egg allergy.");
    });

    it('does NOT blame allergy on a city/price miss ("a dessert under 150" in Mumbai)', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: ['tree_nut'], city: 'Mumbai' }),
      });
      const { token } = await tokRes.json();

      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'search_restaurants', args: { cuisine: 'dessert', max_price: 150 } } }] } },
        { content: { role: 'model', parts: [{ text: 'No desserts under Rs 150 are available in Mumbai.' }] } },
      ];
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'a dessert under 150' }),
      });
      const reply = parseSse(await res.text())
        .filter((e) => e.event === 'text')
        .map((e) => e.data.text)
        .join('');
      expect(reply).not.toMatch(/tree nut allergy|your profile lists/i);
    });
  });
});
