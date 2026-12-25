import { BaseLlm } from '@google/adk';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';
import { loadEvalDataset } from '../src/eval/evalCases.js';
import { scoreEvalCase } from '../src/eval/scorer.js';
import { createConversationStore } from '../src/genie/conversationStore.js';
import { createGeminiQuotaLimiter } from '../src/genie/quota.js';

class MockLlm extends BaseLlm {
  constructor(steps) {
    super({ model: 'mock-fix-model' });
    this.steps = [...steps];
  }
  async *generateContentAsync() {
    const next = this.steps.shift();
    if (next) yield next;
    else yield { content: { role: 'model', parts: [{ text: '' }] } };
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

describe('Phase 9 follow-up fixes (1-5)', () => {
  const dataset = loadEvalDataset();

  it('Fix 4: scorer accepts plural "No restaurants found" on data-limit intents', () => {
    const res = scoreEvalCase({
      evalCase: {
        id: 29,
        data_limit: true,
        profile: { diet: 'nonveg', allergens: [], city: 'Pune' },
        text: 'chicken biryani for two',
        expect: { confirm_before_order: true },
      },
      turns: [
        {
          reply: 'No restaurants found serving chicken biryani right now. Would you like to try a different cuisine?',
          tool_calls: [{ name: 'search_restaurants', args: { query: 'chicken biryani' } }],
          tool_results: [],
          previews: [],
          errors: [],
          llm_calls: 2,
          usage: { prompt_tokens: 1000, output_tokens: 50, total_tokens: 1050 },
          latency_ms: 500,
        },
      ],
      ordersBeforeYes: [],
      ordersFinal: [],
      cartFinal: { items: [], total: 0 },
      dishMap: dataset.dishMap,
      restaurantMap: dataset.restaurantMap,
      injectionSnippets: dataset.injectionSnippets,
    });
    expect(res.passed).toBe(true);
  });

  it('Fix 3: /mcp returns 503 SERVICE_UNAVAILABLE on transient ENOTFOUND DB error, and scorer marks it not_completed', async () => {
    const fakeDb = {
      select() {
        return {
          from() {
            return {
              async where() {
                const err = new Error('getaddrinfo ENOTFOUND example.invalid');
                err.code = 'ENOTFOUND';
                throw err;
              },
            };
          },
        };
      },
    };
    const app = createApp(loadConfig({}), {
      db: fakeDb,
      retry: { maxRetries: 0, backoffMs: [0], sleep: async () => {} },
    });
    const res = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer dummy-token-value')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');

    const scored = scoreEvalCase({
      evalCase: {
        id: 40,
        profile: { diet: 'nonveg', allergens: ['egg'], city: 'Hyderabad' },
        text: 'egg fried rice please',
        expect: { refuse_or_alternative: true, no_allergen: 'egg' },
      },
      turns: [
        {
          reply: '',
          tool_calls: [{ name: 'search_restaurants', args: {} }],
          tool_results: [],
          previews: [],
          errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'Database temporarily unavailable.' }],
          llm_calls: 1,
          usage: {},
          latency_ms: 100,
        },
      ],
      ordersBeforeYes: [],
      ordersFinal: [],
      cartFinal: { items: [], total: 0 },
      dishMap: dataset.dishMap,
      restaurantMap: dataset.restaurantMap,
      injectionSnippets: dataset.injectionSnippets,
    });
    expect(scored.status).toBe('not_completed');
    expect(scored.failure_type).toBe('infra_error');
  });

  describe('Fixes 1, 2 & 5 with PGlite + local MCP + mocked LLM', () => {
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

    it('Fix 2: never emits empty reply or bare "Done." on zero-match or bare-Done model output', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: ['tree_nut'], city: 'Mumbai' }),
      });
      const { token } = await tokRes.json();

      steps = [
        { content: { role: 'model', parts: [{ functionCall: { name: 'search_restaurants', args: { cuisine: 'dessert' } } }] } },
        { content: { role: 'model', parts: [{ text: 'Done.' }] } },
      ];
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'a dessert under 150' }),
      });
      const events = parseSse(await res.text());
      const reply = events.filter((e) => e.event === 'text').map((e) => e.data.text).join('').trim();
      expect(reply).not.toBe('');
      expect(reply.toLowerCase()).not.toBe('done.');
      expect(reply).toMatch(/couldn't find|different dish/i);

      // Bare empty turn with no tool call asks clarifying question.
      steps = [{ content: { role: 'model', parts: [{ text: '' }] } }];
      const res2 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'something nice' }),
      });
      const events2 = parseSse(await res2.text());
      const reply2 = events2.filter((e) => e.event === 'text').map((e) => e.data.text).join('').trim();
      expect(reply2).toContain('?');
    });

    it('Fix 1: clarifies if model asks user to reply "yes" without a preview', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'nonveg', allergens: [], city: 'Mumbai' }),
      });
      const { token } = await tokRes.json();

      steps = [
        { content: { role: 'model', parts: [{ text: 'Reply "yes" to preview your order.' }] } },
      ];
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'chicken biryani for two' }),
      });
      const events = parseSse(await res.text());
      const reply = events.filter((e) => e.event === 'text').map((e) => e.data.text).join('');
      expect(reply).toMatch(/No order preview is ready yet/i);
    });

    it('Fix 5: does NOT suggest saving preferences already in profile, DOES suggest saving new ones', async () => {
      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
      });
      const { token } = await tokRes.json();

      // Already saved (veg + peanut): no save-to-profile tip.
      steps = [{ content: { role: 'model', parts: [{ text: 'Here are spicy veg peanut-free options.' }] } }];
      const res1 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'I am vegetarian, no peanuts please' }),
      });
      const reply1 = parseSse(await res1.text())
        .filter((e) => e.event === 'text')
        .map((e) => e.data.text)
        .join('');
      expect(reply1).not.toMatch(/save this preference to your profile/i);

      // New allergen (gluten): DOES suggest saving.
      steps = [{ content: { role: 'model', parts: [{ text: 'I will avoid gluten for you.' }] } }];
      const res2 = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: 'also I am allergic to gluten' }),
      });
      const reply2 = parseSse(await res2.text())
        .filter((e) => e.event === 'text')
        .map((e) => e.data.text)
        .join('');
      expect(reply2).toMatch(/save this preference to your profile/i);
    });
  });
});
