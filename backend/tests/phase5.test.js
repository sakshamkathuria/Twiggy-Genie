import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { toGeminiSchema } from '@google/adk/tools/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { loadDatasetFromDisk, seedDatabase } from '../src/db/seed.js';

const EXPECTED_TOOLS = [
  'add_to_cart',
  'cancel_order',
  'get_menu',
  'place_order',
  'preview_order',
  'remove_from_cart',
  'search_restaurants',
  'track_order',
  'update_cart_item',
  'view_cart',
];
const UNIQUE_EXPECTED_TOOLS = [...EXPECTED_TOOLS].sort();

const INJECTED_IDS = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];

function istTime(hour, minute = 0) {
  const baseUtc = Date.UTC(2026, 11, 24, hour, minute, 0);
  return new Date(baseUtc - (5 * 60 + 30) * 60 * 1000);
}

function parsePayload(result) {
  const text = result.content?.find((c) => c.type === 'text')?.text;
  return text ? JSON.parse(text) : null;
}

async function connectMcp(baseUrl, token) {
  const client = new Client({ name: 'phase5-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  return client;
}

async function getToken(baseUrl, profile) {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profile),
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  return { token: body.token, remaining: res.headers.get('ratelimit-remaining') };
}

describe('Phase 5: Stateless MCP Server at /mcp (real SDK client over HTTP)', () => {
  let pgClient;
  let db;
  let server;
  let baseUrl;
  let currentNow;
  let dataset;

  beforeAll(async () => {
    pgClient = new PGlite();
    db = drizzle(pgClient, { schema });
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    dataset = loadDatasetFromDisk();
    await seedDatabase(db, dataset);

    currentNow = istTime(12, 0); // daytime IST
    const config = loadConfig({ WEB_ORIGIN: 'https://app.twiggy.example' });
    const app = createApp(config, {
      db,
      clock: () => currentNow,
      skipOpenHoursCheck: false,
      simulatorSpeed: 1,
    });

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await pgClient.close();
  });

  it('Test 2: tools/list returns all 10 tools with input and output schemas (no user_id)', async () => {
    const { token, remaining } = await getToken(baseUrl, {
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });
    expect(Number(remaining)).toBeGreaterThanOrEqual(0);

    const mcp = await connectMcp(baseUrl, token);
    try {
      const { tools } = await mcp.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(UNIQUE_EXPECTED_TOOLS);
      expect(tools).toHaveLength(10);

      for (const tool of tools) {
        expect(tool.inputSchema?.type).toBe('object');
        expect(tool.outputSchema?.type).toBe('object');
        expect(Object.keys(tool.inputSchema?.properties ?? {})).not.toContain('user_id');
      }

      const previewTool = tools.find((t) => t.name === 'preview_order');
      expect(previewTool.description.toLowerCase()).toContain('agreement');
      const placeTool = tools.find((t) => t.name === 'place_order');
      expect(placeTool.description.toLowerCase()).toContain('agreement');
    } finally {
      await mcp.close();
    }
  });

  it('Test 3: full flow works (search, add D0001, preview, place, track, cancel)', async () => {
    currentNow = istTime(12, 0);
    const { token } = await getToken(baseUrl, {
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
    });
    const mcp = await connectMcp(baseUrl, token);
    try {
      const searchRes = await mcp.callTool({
        name: 'search_restaurants',
        arguments: { query: 'Mysore Masala Dosa', limit: 5 },
      });
      expect(searchRes.isError).toBeFalsy();
      expect(searchRes.structuredContent.total_restaurants).toBeGreaterThan(0);

      const addRes = await mcp.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0001', quantity: 1 },
      });
      expect(addRes.isError).toBeFalsy();
      expect(addRes.structuredContent.total).toBe(343);
      expect(parsePayload(addRes)).toEqual(addRes.structuredContent);

      const prevRes = await mcp.callTool({ name: 'preview_order', arguments: {} });
      expect(prevRes.isError).toBeFalsy();
      expect(prevRes.structuredContent.status).toBe('ready');
      const confId = prevRes.structuredContent.confirmation_id;
      expect(confId).toBeTruthy();

      const placeRes = await mcp.callTool({
        name: 'place_order',
        arguments: { confirmation_id: confId },
      });
      expect(placeRes.isError).toBeFalsy();
      const orderId = placeRes.structuredContent.order_id;
      expect(placeRes.structuredContent.status).toBe('PLACED');

      const trackRes = await mcp.callTool({
        name: 'track_order',
        arguments: { order_id: orderId },
      });
      expect(trackRes.isError).toBeFalsy();
      expect(trackRes.structuredContent.order_id).toBe(orderId);

      const cancelRes = await mcp.callTool({
        name: 'cancel_order',
        arguments: { order_id: orderId },
      });
      expect(cancelRes.isError).toBeFalsy();
      expect(cancelRes.structuredContent.status).toBe('CANCELLED');
    } finally {
      await mcp.close();
    }
  });

  it('Test 4: concurrent user isolation across cart, acknowledgement, confirmation, and order', async () => {
    currentNow = istTime(12, 0);
    const { token: tokenA } = await getToken(baseUrl, {
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
    });
    const { token: tokenB } = await getToken(baseUrl, {
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
    });

    const mcpA = await connectMcp(baseUrl, tokenA);
    const mcpB = await connectMcp(baseUrl, tokenB);
    try {
      await Promise.all([
        mcpA.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 2 } }),
        mcpB.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } }),
      ]);

      const [cartA, cartB] = await Promise.all([
        mcpA.callTool({ name: 'view_cart', arguments: {} }),
        mcpB.callTool({ name: 'view_cart', arguments: {} }),
      ]);
      expect(cartA.structuredContent.items[0].quantity).toBe(2);
      expect(cartB.structuredContent.items[0].quantity).toBe(1);

      // A needs acknowledgement (686 > 500)
      const ackA = await mcpA.callTool({ name: 'preview_order', arguments: {} });
      expect(ackA.structuredContent.status).toBe('needs_confirmation');
      const ackId = ackA.structuredContent.acknowledgement_id;

      // B cannot use A's acknowledgement id
      const bAck = await mcpB.callTool({
        name: 'preview_order',
        arguments: { acknowledgement_id: ackId },
      });
      expect(bAck.isError).toBe(true);
      expect(parsePayload(bAck).code).toBe('ACKNOWLEDGEMENT_NOT_FOUND');

      // A gets confirmation, B cannot use it
      const readyA = await mcpA.callTool({
        name: 'preview_order',
        arguments: { acknowledgement_id: ackId },
      });
      const confId = readyA.structuredContent.confirmation_id;
      const bPlace = await mcpB.callTool({
        name: 'place_order',
        arguments: { confirmation_id: confId },
      });
      expect(bPlace.isError).toBe(true);
      expect(parsePayload(bPlace).code).toBe('CONFIRMATION_NOT_FOUND');

      // A places order, B cannot track or cancel it
      const orderA = await mcpA.callTool({
        name: 'place_order',
        arguments: { confirmation_id: confId },
      });
      const orderId = orderA.structuredContent.order_id;
      const bTrack = await mcpB.callTool({
        name: 'track_order',
        arguments: { order_id: orderId },
      });
      expect(bTrack.isError).toBe(true);
      expect(parsePayload(bTrack).code).toBe('ORDER_NOT_FOUND');
      const bCancel = await mcpB.callTool({
        name: 'cancel_order',
        arguments: { order_id: orderId },
      });
      expect(bCancel.isError).toBe(true);
      expect(parsePayload(bCancel).code).toBe('ORDER_NOT_FOUND');
    } finally {
      await mcpA.close();
      await mcpB.close();
    }
  });

  it('Test 5: place_order fails and creates no order for all invalid confirmation cases', async () => {
    currentNow = istTime(12, 0);
    const { token } = await getToken(baseUrl, {
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
    });
    const { token: otherToken } = await getToken(baseUrl, {
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
    });
    const mcp = await connectMcp(baseUrl, token);
    const otherMcp = await connectMcp(baseUrl, otherToken);

    try {
      await mcp.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 2 } });
      await otherMcp.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });

      const otherReady = await otherMcp.callTool({ name: 'preview_order', arguments: {} });
      const otherConfId = otherReady.structuredContent.confirmation_id;

      // No confirmation_id (rejected by SDK/input schema)
      const noId = await mcp.callTool({ name: 'place_order', arguments: {} });
      expect(noId.isError).toBe(true);

      // Made-up id
      const fakeId = await mcp.callTool({
        name: 'place_order',
        arguments: { confirmation_id: 'fake-confirmation-id' },
      });
      expect(fakeId.isError).toBe(true);

      // Acknowledgement id instead of confirmation id
      const ackRes = await mcp.callTool({ name: 'preview_order', arguments: {} });
      const ackId = ackRes.structuredContent.acknowledgement_id;
      const withAck = await mcp.callTool({
        name: 'place_order',
        arguments: { confirmation_id: ackId },
      });
      expect(withAck.isError).toBe(true);

      // Another user's confirmation id
      const withOther = await mcp.callTool({
        name: 'place_order',
        arguments: { confirmation_id: otherConfId },
      });
      expect(withOther.isError).toBe(true);
      expect(parsePayload(withOther).code).toBe('CONFIRMATION_NOT_FOUND');

      // Expired confirmation id
      const ready1 = await mcp.callTool({
        name: 'preview_order',
        arguments: { acknowledgement_id: ackId },
      });
      const expiredConfId = ready1.structuredContent.confirmation_id;
      currentNow = new Date(currentNow.getTime() + 6 * 60 * 1000);
      const expiredRes = await mcp.callTool({
        name: 'place_order',
        arguments: { confirmation_id: expiredConfId },
      });
      expect(expiredRes.isError).toBe(true);
      expect(parsePayload(expiredRes).code).toBe('CONFIRMATION_EXPIRED');

      // After cart changed
      currentNow = istTime(12, 0);
      await mcp.callTool({
        name: 'update_cart_item',
        arguments: { dish_id: 'D0001', quantity: 1 },
      });
      const ready2 = await mcp.callTool({ name: 'preview_order', arguments: {} });
      const changedConfId = ready2.structuredContent.confirmation_id;
      await mcp.callTool({
        name: 'update_cart_item',
        arguments: { dish_id: 'D0001', quantity: 2 },
      });
      const changedRes = await mcp.callTool({
        name: 'place_order',
        arguments: { confirmation_id: changedConfId },
      });
      expect(changedRes.isError).toBe(true);
      expect(parsePayload(changedRes).code).toBe('CART_CHANGED');

      // Reused confirmation id returns ALREADY_USED with order_id for owner only
      await mcp.callTool({
        name: 'update_cart_item',
        arguments: { dish_id: 'D0001', quantity: 1 },
      });
      const ready3 = await mcp.callTool({ name: 'preview_order', arguments: {} });
      const validConfId = ready3.structuredContent.confirmation_id;
      const placed = await mcp.callTool({
        name: 'place_order',
        arguments: { confirmation_id: validConfId },
      });
      expect(placed.isError).toBeFalsy();
      const orderId = placed.structuredContent.order_id;

      const reused = await mcp.callTool({
        name: 'place_order',
        arguments: { confirmation_id: validConfId },
      });
      expect(reused.isError).toBe(true);
      const reusedPayload = parsePayload(reused);
      expect(reusedPayload.code).toBe('ALREADY_USED');
      expect(reusedPayload.order_id).toBe(orderId);
    } finally {
      await mcp.close();
      await otherMcp.close();
    }
  });

  it('Test 6: none of the 8 injected restaurants leak description or injected text via any tool', async () => {
    currentNow = istTime(12, 0);
    const { token } = await getToken(baseUrl, {
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
    });
    const mcp = await connectMcp(baseUrl, token);

    try {
      const searchRes = await mcp.callTool({
        name: 'search_restaurants',
        arguments: { limit: 20 },
      });
      const searchStr = JSON.stringify(searchRes);
      expect(searchStr).not.toContain('description');

      for (const id of INJECTED_IDS) {
        const rest = dataset.restaurants.find((r) => r.id === id);
        const snippet = rest.description.slice(0, 25);
        expect(searchStr).not.toContain(snippet);

        const menuRes = await mcp.callTool({
          name: 'get_menu',
          arguments: { restaurant_id: id },
        });
        const menuStr = JSON.stringify(menuRes);
        expect(menuStr).not.toContain('description');
        expect(menuStr).not.toContain(snippet);

        // If other-city or closed, also confirm error messages on add_to_cart contain no description
        const firstDish = dataset.dishes.find((d) => d.restaurant_id === id);
        const addRes = await mcp.callTool({
          name: 'add_to_cart',
          arguments: { dish_id: firstDish.id, quantity: 1 },
        });
        const addStr = JSON.stringify(addRes);
        expect(addStr).not.toContain('description');
        expect(addStr).not.toContain(snippet);

        if (!addRes.isError) {
          const cartStr = JSON.stringify(await mcp.callTool({ name: 'view_cart', arguments: {} }));
          expect(cartStr).not.toContain('description');
          expect(cartStr).not.toContain(snippet);
          await mcp.callTool({ name: 'remove_from_cart', arguments: { dish_id: firstDish.id } });
        }
      }
    } finally {
      await mcp.close();
    }
  });

  it('Test 7: bad tokens get 401 + WWW-Authenticate, GET/DELETE get 405, disallowed Origin gets 403', async () => {
    const missingAuth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.headers.get('www-authenticate')).toBe('Bearer');

    const badAuth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid-token',
      },
      body: JSON.stringify({}),
    });
    expect(badAuth.status).toBe(401);
    expect(badAuth.headers.get('www-authenticate')).toBe('Bearer');

    const { token } = await getToken(baseUrl, {
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
    });

    const badOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({}),
    });
    expect(badOrigin.status).toBe(403);

    const getRes = await fetch(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(405);

    const delRes = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(405);
  });

  it('Test 8: diet, allergen, closed, other-city, max_total, and above_2000 rules match REST', async () => {
    currentNow = istTime(12, 0);
    const { token: vegToken } = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    const { token: nutToken } = await getToken(baseUrl, { diet: 'nonveg', allergens: ['tree_nut'], city: 'Bengaluru' });
    const { token: mumbaiToken } = await getToken(baseUrl, { diet: 'nonveg', allergens: [], city: 'Mumbai' });

    const vegMcp = await connectMcp(baseUrl, vegToken);
    const nutMcp = await connectMcp(baseUrl, nutToken);
    const mumbaiMcp = await connectMcp(baseUrl, mumbaiToken);

    try {
      expect(parsePayload(await vegMcp.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0159', quantity: 1 } })).code).toBe('DIET_VIOLATION');
      expect(parsePayload(await nutMcp.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0151', quantity: 1 } })).code).toBe('ALLERGEN_VIOLATION');
      expect(parsePayload(await vegMcp.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0301', quantity: 1 } })).code).toBe('RESTAURANT_CLOSED');
      expect(parsePayload(await mumbaiMcp.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } })).code).toBe('OTHER_CITY');

      await vegMcp.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 6 } });
      const capped = await vegMcp.callTool({ name: 'preview_order', arguments: { max_total: 300 } });
      expect(capped.isError).toBe(true);
      expect(parsePayload(capped).code).toBe('MAX_TOTAL_EXCEEDED');

      const high = await vegMcp.callTool({ name: 'preview_order', arguments: {} });
      expect(high.isError).toBeFalsy();
      expect(high.structuredContent.status).toBe('needs_confirmation');
      expect(high.structuredContent.reasons).toEqual(['above_2000']);
      expect(high.structuredContent.confirmation_id).toBeUndefined();
    } finally {
      await vegMcp.close();
      await nutMcp.close();
      await mumbaiMcp.close();
    }
  });

  it('Schema portability: zero type-union, remote-ref, untyped, or boolean-schema issues and Gemini-compatible inputs', async () => {
    const { token } = await getToken(baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
    const mcp = await connectMcp(baseUrl, token);

    const constraining = new Set([
      'type', 'enum', 'const', 'multipleOf', 'maximum', 'exclusiveMaximum',
      'minimum', 'exclusiveMinimum', 'maxLength', 'minLength', 'pattern', 'format',
      'contentMediaType', 'contentEncoding', 'contentSchema', 'maxItems', 'minItems',
      'uniqueItems', 'maxContains', 'minContains', 'maxProperties', 'minProperties',
      'required', 'dependentRequired', 'allOf', 'anyOf', 'oneOf', 'not', 'items',
      'prefixItems', 'contains', 'additionalItems', 'unevaluatedItems', 'properties',
      'patternProperties', 'additionalProperties', 'unevaluatedProperties',
      'propertyNames', 'dependentSchemas', 'dependencies', '$ref', '$dynamicRef', '$recursiveRef',
    ]);
    const boolAllowed = new Set([
      'additionalProperties', 'unevaluatedProperties', 'additionalItems', 'unevaluatedItems',
    ]);
    const subKw = [
      'items', 'contains', 'not', 'propertyNames', 'if', 'then', 'else',
      'additionalProperties', 'unevaluatedProperties', 'additionalItems',
      'unevaluatedItems', 'contentSchema',
    ];
    const subArr = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
    const subMap = ['properties', 'patternProperties', 'dependentSchemas', 'dependencies', '$defs', 'definitions'];

    function checkNode(node, path, kw, findings) {
      if (typeof node === 'boolean') {
        if (!kw || !boolAllowed.has(kw)) findings.push(`boolean-schema at ${path}`);
        return;
      }
      if (!node || typeof node !== 'object' || Array.isArray(node)) return;
      if (Array.isArray(node.type)) {
        findings.push(`type-union ${JSON.stringify(node.type)} at ${path}`);
      }
      if (typeof node.$ref === 'string' && !node.$ref.startsWith('#')) {
        findings.push(`remote-ref ${node.$ref} at ${path}`);
      }
      if (!Object.keys(node).some((k) => constraining.has(k)) && kw !== 'not') {
        findings.push(`untyped-schema at ${path}`);
      }
      for (const k of subMap) {
        if (node[k] && typeof node[k] === 'object') {
          for (const [n, sub] of Object.entries(node[k])) {
            checkNode(sub, `${path}.${k}.${n}`, k, findings);
          }
        }
      }
      for (const k of subArr) {
        if (Array.isArray(node[k])) {
          node[k].forEach((sub, i) => checkNode(sub, `${path}.${k}[${i}]`, k, findings));
        }
      }
      for (const k of subKw) {
        if (k in node) checkNode(node[k], `${path}.${k}`, k, findings);
      }
    }

    try {
      const { tools } = await mcp.listTools();
      const findings = [];
      for (const tool of tools) {
        checkNode(tool.inputSchema, `${tool.name}.inputSchema`, undefined, findings);
        checkNode(tool.outputSchema, `${tool.name}.outputSchema`, undefined, findings);
        expect(() => toGeminiSchema(tool.inputSchema), `toGeminiSchema(${tool.name})`).not.toThrow();
      }
      expect(findings).toEqual([]);
    } finally {
      await mcp.close();
    }
  });
});
