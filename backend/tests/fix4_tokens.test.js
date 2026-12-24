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

describe('Fix 4: prompt token reduction (<50% of baseline 68,360 chars / ~17,090 tokens)', () => {
  let pgClient;
  let db;
  let server;
  let baseUrl;
  const captured = [];
  let step = 0;

  class CaptureLlm extends BaseLlm {
    constructor() {
      super({ model: 'measure' });
    }
    async *generateContentAsync(req) {
      captured.push(req);
      step += 1;
      if (step === 1) {
        yield {
          content: {
            role: 'model',
            parts: [{ functionCall: { name: 'search_restaurants', args: { min_spice: 3, max_price: 300, max_eta: 30 } } }],
          },
        };
      } else if (step === 2) {
        yield {
          content: {
            role: 'model',
            parts: [{ functionCall: { name: 'get_menu', args: { restaurant_id: 'R001' } } }],
          },
        };
      } else {
        yield { content: { role: 'model', parts: [{ text: 'Done.' }] } };
      }
    }
    async connect() {}
  }

  beforeAll(async () => {
    pgClient = new PGlite();
    db = drizzle(pgClient, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    await seedDatabase(db, loadDatasetFromDisk());

    const now = () => istTime(12, 0);
    const config = loadConfig({});
    const store = createConversationStore({ clock: now });
    const limiter = createGeminiQuotaLimiter({ db, rpmLimit: 100, dailyLimit: 100, userDailyLimit: 100, clock: now });
    const app = createApp(config, {
      db,
      clock: now,
      conversationStore: store,
      quotaLimiter: limiter,
      llmFactory: () => new CaptureLlm(),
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
      llmFactory: () => new CaptureLlm(),
    });
    server.removeAllListeners('request');
    server.on('request', appWithUrl);
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await pgClient.close();
  });

  it('strips response schemas and trims prompt payload to under half of baseline', async () => {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }),
    });
    const { token } = await tokRes.json();

    await (
      await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          message: 'order something spicy under 300 in 30 minutes, no peanuts, I am vegetarian',
        }),
      })
    ).text();

    let totalChars = 0;
    for (const req of captured) {
      const sys = JSON.stringify(req.config?.systemInstruction ?? '').length;
      const tools = JSON.stringify(req.config?.tools ?? []).length;
      const contents = JSON.stringify(req.contents ?? []).length;
      totalChars += sys + tools + contents;

      const decls = req.config?.tools?.[0]?.functionDeclarations ?? [];
      for (const d of decls) {
        expect(d.response).toBeUndefined();
        expect(d.responseJsonSchema).toBeUndefined();
      }
    }

    // Baseline measured before Fix 4: 20,006 + 21,692 + 26,662 = 68,360 chars (~17,090 tokens).
    expect(totalChars).toBeLessThan(68360 / 2);
  });
});
