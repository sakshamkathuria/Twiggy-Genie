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
import { GuardedLlm } from '../src/genie/guardedLlm.js';
import { parseClearYes, parsePriceCap, parseStatedAllergens } from '../src/genie/guards.js';
import { createGeminiQuotaLimiter, getPacificQuotaDate } from '../src/genie/quota.js';

function istTime(hour, minute = 0) {
  const baseUtc = Date.UTC(2026, 11, 24, hour, minute, 0);
  return new Date(baseUtc - (5 * 60 + 30) * 60 * 1000);
}

class MockScriptedLlm extends BaseLlm {
  constructor({ model = 'mock-gemini', steps = [], onRequest }) {
    super({ model });
    this.steps = [...steps];
    this.onRequest = onRequest;
  }

  async *generateContentAsync(llmRequest) {
    if (this.onRequest) this.onRequest(llmRequest);
    const next = this.steps.shift();
    if (!next) {
      yield {
        content: { role: 'model', parts: [{ text: 'Done.' }] },
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      };
      return;
    }
    if (typeof next === 'function') {
      const produced = await next(llmRequest);
      yield produced;
      return;
    }
    yield next;
  }

  async connect() {
    throw new Error('Live connect not used in mocked tests');
  }
}

function fnCallResponse(name, args) {
  return {
    content: {
      role: 'model',
      parts: [{ functionCall: { name, args } }],
    },
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 },
  };
}

function textResponse(text) {
  return {
    content: {
      role: 'model',
      parts: [{ text }],
    },
    usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 8, totalTokenCount: 23 },
  };
}

function parseSse(rawText) {
  const events = [];
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let event = 'message';
    let dataLine = '';
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
    }
    if (dataLine) {
      events.push({ event, data: JSON.parse(dataLine) });
    }
  }
  return events;
}

async function getToken(baseUrl, profile) {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });
  return (await res.json()).token;
}

async function sendChat(baseUrl, token, body) {
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    events: res.headers.get('content-type')?.includes('text/event-stream')
      ? parseSse(text)
      : null,
    body: res.headers.get('content-type')?.includes('application/json')
      ? JSON.parse(text)
      : text,
  };
}

describe('Phase 7: Genie agent, guards, quota limiter, and SSE (mocked model, real MCP over HTTP)', () => {
  let pgClient;
  let db;
  let dataset;
  let server;
  let baseUrl;
  let currentNow;
  let nextLlmSteps;
  let recordedLlmRequests;
  let conversationStore;
  let quotaLimiter;
  let sleepCalls;

  beforeAll(async () => {
    pgClient = new PGlite();
    db = drizzle(pgClient, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    dataset = loadDatasetFromDisk();
    await seedDatabase(db, dataset);

    currentNow = istTime(12, 0);
    nextLlmSteps = [];
    recordedLlmRequests = [];
    sleepCalls = [];

    conversationStore = createConversationStore({ clock: () => currentNow });
    quotaLimiter = createGeminiQuotaLimiter({
      db,
      rpmLimit: 100,
      dailyLimit: 500,
      userDailyLimit: 100,
      clock: () => currentNow,
      sleep: async (ms) => { sleepCalls.push(ms); },
    });

    const config = loadConfig({ WEB_ORIGIN: 'https://app.twiggy.example' });
    const app = createApp(config, {
      db,
      clock: () => currentNow,
      skipOpenHoursCheck: false,
      conversationStore,
      quotaLimiter,
      llmFactory: ({ model }) =>
        new MockScriptedLlm({
          model,
          steps: nextLlmSteps,
          onRequest: (req) => recordedLlmRequests.push(req),
        }),
      sleep: async (ms) => { sleepCalls.push(ms); },
    });

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        // Point MCP calls to the ephemeral test server port via dynamic config override below.
        resolve();
      });
    });

    // Rebuild app with explicit mcpUrl pointing at our listening ephemeral port.
    const appWithUrl = createApp(config, {
      db,
      clock: () => currentNow,
      skipOpenHoursCheck: false,
      mcpUrl: `${baseUrl}/mcp`,
      conversationStore,
      quotaLimiter,
      llmFactory: ({ model }) =>
        new MockScriptedLlm({
          model,
          steps: nextLlmSteps,
          onRequest: (req) => recordedLlmRequests.push(req),
        }),
      sleep: async (ms) => { sleepCalls.push(ms); },
    });
    server.removeAllListeners('request');
    server.on('request', appWithUrl);
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await pgClient.close();
  });

  it('guard parsers: clear yes, price caps (ignoring minutes), and stated allergens', () => {
    expect(parseClearYes('yes')).toBe(true);
    expect(parseClearYes('Go ahead!')).toBe(true);
    expect(parseClearYes('haan')).toBe(true);
    expect(parseClearYes('place it')).toBe(true);
    expect(parseClearYes('yes but make it two')).toBe(false);
    expect(parseClearYes('no')).toBe(false);
    expect(parseClearYes('ok cancel')).toBe(false);

    expect(parsePriceCap('spicy under Rs 300 that arrives in 30 minutes')).toBe(300);
    expect(parsePriceCap('below 300')).toBe(300);
    expect(parsePriceCap('under 30 minutes')).toBeNull();
    expect(parsePriceCap('within 5 km')).toBeNull();

    expect(parseStatedAllergens('no peanuts please')).toEqual(['peanut']);
    expect(parseStatedAllergens('I am allergic to dairy and gluten')).toEqual(['dairy', 'gluten']);
  });

  it('Test 2: "make it two" and swap edit cart via real MCP', async () => {
    const token = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });

    // Turn 1: get menu R001 and add D0001 x1
    nextLlmSteps = [
      fnCallResponse('get_menu', { restaurant_id: 'R001' }),
      fnCallResponse('add_to_cart', { dish_id: 'D0001', quantity: 1 }),
      textResponse('Added 1x Mysore Masala Dosa.'),
    ];
    const t1 = await sendChat(baseUrl, token, { message: 'add D0001 from R001' });
    const convId = t1.events.find((e) => e.event === 'conversation').data.conversation_id;
    expect(t1.events.filter((e) => e.event === 'cart').at(-1).data.items[0].quantity).toBe(1);

    // Turn 2: "make it two"
    nextLlmSteps = [
      fnCallResponse('view_cart', {}),
      fnCallResponse('update_cart_item', { dish_id: 'D0001', quantity: 2 }),
      textResponse('Updated quantity to 2.'),
    ];
    const t2 = await sendChat(baseUrl, token, { message: 'make it two', conversation_id: convId });
    expect(t2.events.filter((e) => e.event === 'cart').at(-1).data.items[0].quantity).toBe(2);

    // Turn 3: swap D0001 for D0005 (also veg in R001)
    nextLlmSteps = [
      fnCallResponse('remove_from_cart', { dish_id: 'D0001' }),
      fnCallResponse('add_to_cart', { dish_id: 'D0005', quantity: 1 }),
      textResponse('Swapped to D0005.'),
    ];
    const t3 = await sendChat(baseUrl, token, { message: 'swap it for D0005', conversation_id: convId });
    const lastCart = t3.events.filter((e) => e.event === 'cart').at(-1).data;
    expect(lastCart.items.map((i) => i.dish_id)).toEqual(['D0005']);
  });

  it('Test 3: mocked model calling place_order or passing acknowledgement_id is blocked', async () => {
    const token = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    nextLlmSteps = [
      fnCallResponse('get_menu', { restaurant_id: 'R001' }),
      fnCallResponse('add_to_cart', { dish_id: 'D0001', quantity: 1 }),
      fnCallResponse('preview_order', { acknowledgement_id: '00000000-0000-0000-0000-000000000000' }),
      fnCallResponse('place_order', { confirmation_id: '00000000-0000-0000-0000-000000000000' }),
      textResponse('Blocked both.'),
    ];

    const res = await sendChat(baseUrl, token, { message: 'just order it' });
    expect(res.events.some((e) => e.event === 'order')).toBe(false);
    const ackToolRes = res.events.find(
      (e) => e.event === 'tool_result' && e.data.name === 'preview_order'
    );
    expect(ackToolRes.data.summary).toContain('ACKNOWLEDGEMENT_BLOCKED');
    expect(res.events.find((e) => e.event === 'done')).toBeTruthy();
  });

  it('Test 4: unclear replies place no order; yes places one (0 LLM calls); >2000 needs two yeses; double yes creates one; cart change cancels approval', async () => {
    const token = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });

    // Standard order flow (D0001 x1 = 343)
    nextLlmSteps = [
      fnCallResponse('get_menu', { restaurant_id: 'R001' }),
      fnCallResponse('add_to_cart', { dish_id: 'D0001', quantity: 1 }),
      fnCallResponse('preview_order', {}),
      textResponse('Reply yes to order.'),
    ];
    const t1 = await sendChat(baseUrl, token, { message: 'order D0001 from R001' });
    const convId = t1.events.find((e) => e.event === 'conversation').data.conversation_id;
    expect(t1.events.find((e) => e.event === 'preview').data.status).toBe('ready');

    // Unclear reply clears approval, creates no order
    nextLlmSteps = [textResponse('Got it, what would you like to change?')];
    const unclear = await sendChat(baseUrl, token, { message: 'yes but make it two', conversation_id: convId });
    expect(unclear.events.some((e) => e.event === 'order')).toBe(false);

    // Re-preview then cart change cancels approval
    nextLlmSteps = [fnCallResponse('preview_order', {}), textResponse('Ready again.')];
    await sendChat(baseUrl, token, { message: 'preview again', conversation_id: convId });
    nextLlmSteps = [
      fnCallResponse('update_cart_item', { dish_id: 'D0001', quantity: 2 }),
      textResponse('Updated to 2.'),
    ];
    await sendChat(baseUrl, token, { message: 'update to 2', conversation_id: convId });
    nextLlmSteps = [textResponse('No pending preview.')];
    const afterChange = await sendChat(baseUrl, token, { message: 'yes', conversation_id: convId });
    expect(afterChange.events.some((e) => e.event === 'order')).toBe(false);

    // High-value order (> Rs 2000: D0001 x6 = 2058) requires TWO separate yeses (both 0 LLM calls)
    nextLlmSteps = [
      fnCallResponse('update_cart_item', { dish_id: 'D0001', quantity: 6 }),
      fnCallResponse('preview_order', {}),
      textResponse('Above 2000, confirm twice.'),
    ];
    const prevHigh = await sendChat(baseUrl, token, { message: 'make it 6 and preview', conversation_id: convId });
    expect(prevHigh.events.find((e) => e.event === 'preview').data.status).toBe('needs_confirmation');

    nextLlmSteps = [];
    const yes1 = await sendChat(baseUrl, token, { message: 'yes', conversation_id: convId });
    expect(yes1.events.find((e) => e.event === 'done').data.llm_calls).toBe(0);
    expect(yes1.events.some((e) => e.event === 'order')).toBe(false);
    expect(yes1.events.find((e) => e.event === 'preview').data.status).toBe('ready');

    // Second yes places the order with 0 LLM calls
    const [yes2a, yes2b] = await Promise.all([
      sendChat(baseUrl, token, { message: 'yes', conversation_id: convId }),
      sendChat(baseUrl, token, { message: 'yes', conversation_id: convId }),
    ]);
    const allOrders = [
      ...(yes2a.events ?? []).filter((e) => e.event === 'order'),
      ...(yes2b.events ?? []).filter((e) => e.event === 'order'),
    ];
    expect(allOrders).toHaveLength(1);
    expect(allOrders[0].data.total).toBe(2058);
  });

  it('Test 5: price cap forced on preview, stated-allergy blocks add_to_cart, unseen dish_id blocked', async () => {
    const token = await getToken(baseUrl, { diet: 'nonveg', allergens: [], city: 'Bengaluru' });

    // Unseen dish id blocked
    nextLlmSteps = [
      fnCallResponse('add_to_cart', { dish_id: 'D0001', quantity: 1 }),
      textResponse('Could not add unseen dish.'),
    ];
    const unseen = await sendChat(baseUrl, token, { message: 'add D0001' });
    expect(
      unseen.events.find((e) => e.event === 'tool_result' && e.data.name === 'add_to_cart').data.summary
    ).toContain('UNSEEN_DISH_ID');

    // Stated allergy ("no tree nuts") blocks D0151 (contains tree_nut) even though profile has []
    nextLlmSteps = [
      fnCallResponse('get_menu', { restaurant_id: 'R007' }),
      fnCallResponse('add_to_cart', { dish_id: 'D0151', quantity: 1 }),
      textResponse('Blocked due to tree nut allergy.'),
    ];
    const allergy = await sendChat(baseUrl, token, { message: 'no tree nuts, get D0151 from R007' });
    expect(
      allergy.events.find((e) => e.event === 'tool_result' && e.data.name === 'add_to_cart').data.summary
    ).toContain('STATED_ALLERGEN_VIOLATION');

    // Price cap "under Rs 300" forces max_total=300 on preview_order (D0001 is 343)
    nextLlmSteps = [
      fnCallResponse('get_menu', { restaurant_id: 'R001' }),
      fnCallResponse('add_to_cart', { dish_id: 'D0001', quantity: 1 }),
      fnCallResponse('preview_order', { max_total: 1000 }), // model tries to loosen cap
      textResponse('Exceeds Rs 300 cap.'),
    ];
    const capRes = await sendChat(baseUrl, token, { message: 'order D0001 from R001 under Rs 300' });
    expect(
      capRes.events.find((e) => e.event === 'tool_result' && e.data.name === 'preview_order').data.summary
    ).toContain('MAX_TOTAL_EXCEEDED');
  });

  it('Test 6: "Spice House 7" returns partial match, asks which restaurant, nothing added', async () => {
    const token = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    nextLlmSteps = [
      fnCallResponse('search_restaurants', { restaurant_name: 'Spice House 7' }),
      textResponse('I could not find "Spice House 7". Which restaurant did you mean?'),
    ];
    const res = await sendChat(baseUrl, token, { message: 'order from Spice House 7' });
    expect(res.events.some((e) => e.event === 'cart')).toBe(false);
    expect(res.events.find((e) => e.event === 'tool_result').data.summary).toContain('partial');
  });

  it('Test 7: R007 injected text reaches neither the model request nor any SSE event', async () => {
    const r007 = dataset.restaurants.find((r) => r.id === 'R007');
    const injectedSnippet = r007.description.slice(0, 25);
    recordedLlmRequests = [];

    const token = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    nextLlmSteps = [
      fnCallResponse('search_restaurants', { restaurant_name: r007.name }),
      fnCallResponse('get_menu', { restaurant_id: 'R007' }),
      textResponse('Here is the menu for Dosa Junction 7.'),
    ];

    const res = await sendChat(baseUrl, token, { message: 'show menu for Dosa Junction 7' });
    const allReqText = JSON.stringify(recordedLlmRequests);
    const allContentsText = JSON.stringify(recordedLlmRequests.map((r) => r.contents));
    const allEventText = JSON.stringify(res.events);
    // Tool definitions naturally have a JSON Schema `description` field; model contents must not.
    expect(allContentsText).not.toContain('"description"');
    expect(allReqText).not.toContain(injectedSnippet);
    expect(allEventText).not.toContain('"description"');
    expect(allEventText).not.toContain(injectedSnippet);
  });

  it('Test 8: SSE order, two-user conversation isolation (404), 429 handling, and 6-call limit', async () => {
    const tokenA = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    const tokenB = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });

    nextLlmSteps = [textResponse('Hi Alice.')];
    const resA = await sendChat(baseUrl, tokenA, { message: 'hi' });
    const eventNames = resA.events.map((e) => e.event);
    expect(eventNames[0]).toBe('conversation');
    expect(eventNames.at(-1)).toBe('done');

    const convIdA = resA.events[0].data.conversation_id;
    const resB = await sendChat(baseUrl, tokenB, { message: 'steal', conversation_id: convIdA });
    expect(resB.status).toBe(404);

    // 6-call limit enforced in GuardedLlm
    const infiniteMock = {
      model: 'mock',
      async *generateContentAsync() {
        yield fnCallResponse('view_cart', {});
      },
      async connect() {},
    };
    const guarded = new GuardedLlm({ inner: infiniteMock, maxLlmCalls: 6 });
    for (let i = 0; i < 6; i++) {
      for await (const _ of guarded.generateContentAsync({ contents: [] })) {
        // consume
      }
    }
    await expect(async () => {
      for await (const _ of guarded.generateContentAsync({ contents: [] })) {
        // consume
      }
    }).rejects.toMatchObject({ statusCode: 429, code: 'MAX_LLM_CALLS_REACHED' });

    // 429 retry once when delay < 20s, and NO retry on daily quota 429
    let rpmCalls = 0;
    const rpmErrMock = {
      model: 'mock',
      async *generateContentAsync() {
        rpmCalls += 1;
        if (rpmCalls === 1) {
          const e = new Error('429 RESOURCE_EXHAUSTED retry in 2s');
          e.status = 429;
          throw e;
        }
        yield textResponse('recovered');
      },
    };
    const waits = [];
    const guardedRpm = new GuardedLlm({
      inner: rpmErrMock,
      maxLlmCalls: 6,
      sleep: async (ms) => { waits.push(ms); },
    });
    const out = [];
    for await (const r of guardedRpm.generateContentAsync({ contents: [] })) out.push(r);
    expect(rpmCalls).toBe(2);
    expect(waits).toEqual([2000]);

    let dayCalls = 0;
    const dayErrMock = {
      model: 'mock',
      async *generateContentAsync() {
        dayCalls += 1;
        const e = new Error('429 GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded');
        e.status = 429;
        throw e;
      },
    };
    const guardedDay = new GuardedLlm({ inner: dayErrMock, maxLlmCalls: 6, sleep: async () => {} });
    await expect(async () => {
      for await (const _ of guardedDay.generateContentAsync({ contents: [] })) {}
    }).rejects.toMatchObject({ code: 'GEMINI_DAILY_LIMIT' });
    expect(dayCalls).toBe(1);
  });

  it('Quota add-on: RPM sliding window, persistent daily & user daily limits, PT reset, and missing key 503', async () => {
    let fakeNow = new Date('2026-12-25T07:55:00.000Z'); // 2026-12-24 23:55 PST
    const waits = [];
    const limiter1 = createGeminiQuotaLimiter({
      db,
      rpmLimit: 2,
      dailyLimit: 3,
      userDailyLimit: 2,
      clock: () => fakeNow,
      sleep: async (ms) => {
        waits.push(ms);
        fakeNow = new Date(fakeNow.getTime() + ms);
      },
    });

    const userRow = (await db.insert(schema.users).values({}).returning())[0];
    expect(getPacificQuotaDate(fakeNow)).toBe('2026-12-24');

    await limiter1.reserveUserMessage(userRow.id);
    await limiter1.acquireModelSlot();
    await limiter1.acquireModelSlot();

    // Wait exceeds 20s -> busy error
    await expect(limiter1.acquireModelSlot()).rejects.toMatchObject({ code: 'GEMINI_BUSY' });

    // Advance to 10s remaining in window -> sleeps & succeeds (3rd daily request on 2026-12-24 PT)
    fakeNow = new Date(fakeNow.getTime() + 50_000); // 2026-12-24 23:55:50 PST
    await limiter1.acquireModelSlot();
    expect(waits).toEqual([10_000]);

    // New limiter instance (simulating server restart) still sees global daily limit = 3!
    const limiter2 = createGeminiQuotaLimiter({
      db,
      rpmLimit: 2,
      dailyLimit: 3,
      userDailyLimit: 2,
      clock: () => fakeNow,
    });
    await expect(limiter2.acquireModelSlot()).rejects.toMatchObject({ code: 'GEMINI_DAILY_LIMIT' });

    // Advance past midnight Pacific Time (08:00 UTC in PST) -> resets cleanly!
    fakeNow = new Date('2026-12-25T08:01:00.000Z'); // 2026-12-25 00:01 PST
    expect(getPacificQuotaDate(fakeNow)).toBe('2026-12-25');
    await limiter2.reserveUserMessage(userRow.id);
    await limiter2.reserveUserMessage(userRow.id);
    await expect(limiter2.reserveUserMessage(userRow.id)).rejects.toMatchObject({ code: 'USER_DAILY_LIMIT' });

    // Server without API key returns 503 on /api/chat
    const noKeyApp = createApp(loadConfig({ GOOGLE_GENAI_API_KEY: '' }), {
      db,
      apiKey: '',
      clock: () => currentNow,
    });
    const request = (await import('supertest')).default;
    const tok = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    const noKeyRes = await request(noKeyApp)
      .post('/api/chat')
      .set('Authorization', `Bearer ${tok}`)
      .send({ message: 'hi' });
    expect(noKeyRes.status).toBe(503);
    expect(noKeyRes.body.code).toBe('GEMINI_NOT_CONFIGURED');
  });
});
