import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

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

const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 120_000);

function getBaseUrl() {
  const raw = process.env.BASE_URL?.trim();
  if (!raw) {
    throw new Error('BASE_URL is required for npm run smoke:live (e.g. BASE_URL=https://your-service.onrender.com)');
  }
  return raw.replace(/\/+$/, '');
}

async function timed(label, fn) {
  const start = Date.now();
  const result = await fn();
  console.log(`[${label}] ${Date.now() - start} ms`);
  return result;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
}

async function createMcpClient(baseUrl, token) {
  const client = new Client({ name: 'smoke-live', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  return { client, transport };
}

function parseToolPayload(result) {
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const text = result.content?.find((c) => c.type === 'text')?.text;
  return text ? JSON.parse(text) : null;
}

async function main() {
  const baseUrl = getBaseUrl();
  console.log(`Running smoke:live against ${baseUrl} (timeout=${TIMEOUT_MS}ms)`);

  // 1. Health
  const health = await timed('GET /health', () => fetchJson(`${baseUrl}/health`));
  if (health.status !== 200 || health.body?.status !== 'ok') {
    throw new Error(`Health check failed: ${health.status} ${JSON.stringify(health.body)}`);
  }

  // 2. Eval tokens (A & B)
  const evalA = await timed('POST /api/eval/token (A)', () =>
    fetchJson(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
    })
  );
  if (evalA.status !== 200 || !evalA.body?.token) {
    throw new Error(`Eval token A failed: ${evalA.status}`);
  }
  console.log(`  token A: <REDACTED> (RateLimit-Remaining=${evalA.headers.get('ratelimit-remaining')})`);

  const evalB = await timed('POST /api/eval/token (B)', () =>
    fetchJson(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
    })
  );
  if (evalB.status !== 200 || !evalB.body?.token) {
    throw new Error(`Eval token B failed: ${evalB.status}`);
  }
  console.log(`  token B: <REDACTED> (RateLimit-Remaining=${evalB.headers.get('ratelimit-remaining')})`);

  const connA = await createMcpClient(baseUrl, evalA.body.token);
  const connB = await createMcpClient(baseUrl, evalB.body.token);

  try {
    // 3. tools/list
    const listRes = await timed('MCP tools/list', () => connA.client.listTools());
    const toolNames = listRes.tools.map((t) => t.name).sort();
    console.log(`  tools (${toolNames.length}): ${toolNames.join(', ')}`);
    if (JSON.stringify(toolNames) !== JSON.stringify(EXPECTED_TOOLS)) {
      throw new Error(`Unexpected tools list: ${toolNames.join(', ')}`);
    }

    // 4. place_order with fake confirmation id
    const fakeRes = await timed('MCP place_order (fake id)', () =>
      connA.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: '00000000-0000-0000-0000-000000000000' },
      })
    );
    if (!fakeRes.isError) {
      throw new Error('Expected place_order with fake id to return isError=true');
    }
    console.log(`  fake place_order error: ${fakeRes.content?.[0]?.text}`);

    // 5. Menu check on R001 and verify no description
    const menuRes = await timed('MCP get_menu (R001)', () =>
      connA.client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } })
    );
    const menuJson = JSON.stringify(menuRes);
    if (menuJson.includes('description')) {
      throw new Error('get_menu response unexpectedly contained "description"');
    }

    // 6. Full order -> cancel flow
    const addRes = await timed('MCP add_to_cart (D0001 x1)', () =>
      connA.client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } })
    );
    if (addRes.isError) {
      const payload = parseToolPayload(addRes);
      if (payload?.code === 'RESTAURANT_CLOSED') {
        console.log('  R001 is currently closed by IST open_hours; skipping order placement (run during 10:00-23:00 IST or with SKIP_OPEN_HOURS_CHECK=true).');
        return;
      }
      throw new Error(`add_to_cart failed: ${JSON.stringify(payload)}`);
    }

    // Two-user isolation: B's cart must still be empty
    const cartB = await timed('MCP view_cart (B isolation)', () =>
      connB.client.callTool({ name: 'view_cart', arguments: {} })
    );
    const cartBData = parseToolPayload(cartB);
    if (cartBData.items.length !== 0) {
      throw new Error('Isolation failure: User B saw items in cart');
    }

    const prevRes = await timed('MCP preview_order (A)', () =>
      connA.client.callTool({ name: 'preview_order', arguments: {} })
    );
    const prevData = parseToolPayload(prevRes);
    if (prevRes.isError || prevData.status !== 'ready' || !prevData.confirmation_id) {
      throw new Error(`preview_order failed: ${JSON.stringify(prevData)}`);
    }

    // B cannot use A's confirmation id
    const bUseConf = await timed('MCP place_order (B uses A confirmation)', () =>
      connB.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prevData.confirmation_id },
      })
    );
    if (!bUseConf.isError) {
      throw new Error('Isolation failure: User B used User A confirmation_id');
    }

    const placeRes = await timed('MCP place_order (A)', () =>
      connA.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: prevData.confirmation_id },
      })
    );
    const orderData = parseToolPayload(placeRes);
    if (placeRes.isError || !orderData.order_id) {
      throw new Error(`place_order failed: ${JSON.stringify(orderData)}`);
    }

    // B cannot track A's order
    const bTrack = await timed('MCP track_order (B uses A order_id)', () =>
      connB.client.callTool({
        name: 'track_order',
        arguments: { order_id: orderData.order_id },
      })
    );
    if (!bTrack.isError) {
      throw new Error('Isolation failure: User B tracked User A order_id');
    }

    const trackRes = await timed('MCP track_order (A)', () =>
      connA.client.callTool({ name: 'track_order', arguments: { order_id: orderData.order_id } })
    );
    const trackData = parseToolPayload(trackRes);
    console.log(`  order status before cancel: ${trackData.status}`);

    const cancelRes = await timed('MCP cancel_order (A)', () =>
      connA.client.callTool({ name: 'cancel_order', arguments: { order_id: orderData.order_id } })
    );
    const cancelData = parseToolPayload(cancelRes);
    if (cancelRes.isError || cancelData.status !== 'CANCELLED') {
      throw new Error(`cancel_order failed: ${JSON.stringify(cancelData)}`);
    }

    console.log('smoke:live PASS');
  } finally {
    await connA.client.close();
    await connB.client.close();
  }
}

main().catch((err) => {
  console.error('smoke:live FAILED:', err.message);
  process.exit(1);
});
