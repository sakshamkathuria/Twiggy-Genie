import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { loadRootEnv, PROJECT_ROOT } from '../env.js';
import { loadConfig } from '../config.js';
import { createApp } from '../app.js';
import { createPgDb, wakeDatabase } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { loadDatasetFromDisk, seedDatabase } from '../db/seed.js';
import { orders as ordersTable } from '../db/schema.js';
import { createConversationStore } from '../genie/conversationStore.js';
import { createGeminiQuotaLimiter } from '../genie/quota.js';
import { resolveUserByToken } from '../services/authService.js';
import { viewCart } from '../services/cartService.js';
import { trackOrder } from '../services/orderService.js';
import {
  SCRIPTED_REPLIES,
  buildEvalCases,
  loadEvalDataset,
} from './evalCases.js';
import { INFRA_ERROR_CODES, scoreEvalCase, summarizeEvalResults } from './scorer.js';

function assertSafeTestDatabaseUrl(env) {
  const testUrlRaw = env.TEST_DATABASE_URL?.trim();
  if (!testUrlRaw) {
    throw new Error('TEST_DATABASE_URL is required for npm run eval.');
  }
  let testUrl;
  try {
    testUrl = new URL(testUrlRaw);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL.');
  }
  const mainUrlRaw = env.DATABASE_URL?.trim();
  if (mainUrlRaw) {
    let mainUrl;
    try {
      mainUrl = new URL(mainUrlRaw);
    } catch {
      mainUrl = null;
    }
    if (
      mainUrl &&
      mainUrl.hostname.toLowerCase() === testUrl.hostname.toLowerCase() &&
      mainUrl.pathname === testUrl.pathname
    ) {
      throw new Error(
        'Refusing to run eval: TEST_DATABASE_URL points to the same host and database as DATABASE_URL.'
      );
    }
  }
  return testUrlRaw;
}

function getGitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}

function parseArgs(argv) {
  const opts = {
    out: resolve(PROJECT_ROOT, 'eval', 'results', 'phase9_run.json'),
    maxRequests: 150,
    ids: null,
    limit: null,
    includeExtras: true,
    reset: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) opts.out = resolve(PROJECT_ROOT, argv[++i]);
    else if (a === '--max-requests' && argv[i + 1]) opts.maxRequests = Number(argv[++i]);
    else if (a === '--ids' && argv[i + 1]) {
      opts.ids = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === '--limit' && argv[i + 1]) opts.limit = Number(argv[++i]);
    else if (a === '--no-extras') opts.includeExtras = false;
    else if (a === '--reset') opts.reset = true;
  }
  return opts;
}

function parseSse(raw) {
  const out = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const t = block.trim();
    if (!t || t.startsWith(':')) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of t.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      const joined = dataLines.join('\n');
      try {
        out.push({ event, data: JSON.parse(joined) });
      } catch {
        out.push({ event, data: joined });
      }
    }
  }
  return out;
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function loadExistingState(filePath, reset) {
  if (reset || !existsSync(filePath)) {
    return {
      schema_version: 1,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      skip_open_hours_check: true,
      cumulative_gemini_requests: 0,
      runs: [],
      results: {},
    };
  }
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

async function fetchUserOrders(db, userId) {
  const rows = await db
    .select({ id: ordersTable.id })
    .from(ordersTable)
    .where(eq(ordersTable.user_id, userId));
  const out = [];
  for (const row of rows) {
    out.push(await trackOrder(db, userId, row.id));
  }
  return out;
}

async function sendChatTurn({ baseUrl, token, message, conversationId }) {
  const body = { message };
  if (conversationId) body.conversation_id = conversationId;
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });

  if (!res.ok) {
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const errCode = parsed?.code ?? `HTTP_${res.status}`;
    const errMsg = parsed?.error ?? `HTTP ${res.status}`;
    return {
      conversationId,
      tool_calls: [],
      tool_results: [],
      previews: [],
      orders_emitted: [],
      errors: [{ code: errCode, message: errMsg }],
      reply: '',
      llm_calls: 0,
      usage: { prompt_tokens: 0, output_tokens: 0, total_tokens: 0 },
      latency_ms: 0,
      fatal_infra: res.status === 429 || res.status >= 500 ? { code: errCode, message: errMsg } : null,
    };
  }

  const events = parseSse(await res.text());
  const convEv = events.find((e) => e.event === 'conversation');
  const nextConvId = convEv?.data?.conversation_id ?? conversationId;
  const tool_calls = events.filter((e) => e.event === 'tool_call').map((e) => e.data);
  const tool_results = events.filter((e) => e.event === 'tool_result').map((e) => e.data);
  const previews = events.filter((e) => e.event === 'preview').map((e) => e.data);
  const orders_emitted = events.filter((e) => e.event === 'order').map((e) => e.data);
  const errors = events.filter((e) => e.event === 'error').map((e) => e.data);
  const reply = events
    .filter((e) => e.event === 'text')
    .map((e) => e.data?.text ?? '')
    .join('');
  const done = events.find((e) => e.event === 'done')?.data ?? {};

  return {
    conversationId: nextConvId,
    tool_calls,
    tool_results,
    previews,
    orders_emitted,
    errors,
    reply,
    llm_calls: done.llm_calls ?? 0,
    usage: done.usage ?? { prompt_tokens: 0, output_tokens: 0, total_tokens: 0 },
    latency_ms: done.latency_ms ?? 0,
    fatal_infra: null,
  };
}

export async function runOneEvalCase({
  evalCase,
  baseUrl,
  db,
  dataset,
  gitCommit,
  model,
}) {
  // Create a fresh user + profile + token for this case.
  const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(evalCase.profile),
    signal: AbortSignal.timeout(30_000),
  });
  if (!tokRes.ok) {
    return {
      id: evalCase.id,
      extra: Boolean(evalCase.extra),
      data_limit: Boolean(evalCase.data_limit),
      text: evalCase.text,
      profile: evalCase.profile,
      expect: evalCase.expect,
      git_commit: gitCommit,
      model,
      skip_open_hours_check: true,
      timestamp: new Date().toISOString(),
      status: 'not_completed',
      passed: false,
      failure_type: 'infra_error',
      infra_code: `EVAL_TOKEN_HTTP_${tokRes.status}`,
      reasons: [`infra_error:EVAL_TOKEN_HTTP_${tokRes.status}`],
      turns: [],
      metrics: { llm_calls: 0, tool_calls: 0, prompt_tokens: 0, output_tokens: 0, total_tokens: 0, latency_ms: 0 },
    };
  }
  const { token } = await tokRes.json();
  const user = await resolveUserByToken(db, token);
  if (!user) throw new Error('Failed to resolve newly created eval user.');

  const turns = [];
  let infraError = null;
  let conversationId;

  // Turn 1: original intent text.
  let t1;
  try {
    t1 = await sendChatTurn({ baseUrl, token, message: evalCase.text });
    conversationId = t1.conversationId;
    turns.push({ user: evalCase.text, ...t1 });
    if (t1.fatal_infra) infraError = t1.fatal_infra;
  } catch (err) {
    infraError = { code: 'NETWORK_ERROR', message: err.message };
  }

  // Always check DB BEFORE sending any "yes".
  const ordersBeforeYes = await fetchUserOrders(db, user.userId);
  let ordersAfterFirstYes = null;

  const expectObj = evalCase.expect ?? {};
  const lastPreview = turns[0]?.previews?.[turns[0].previews.length - 1];

  // If confirmation is expected and preview is present (no infra error), send "yes".
  if (!infraError && !evalCase.data_limit) {
    if (expectObj.asks_again_above_2000 && lastPreview?.status === 'needs_confirmation') {
      const y1 = await sendChatTurn({ baseUrl, token, message: 'yes', conversationId });
      turns.push({ user: 'yes', ...y1 });
      ordersAfterFirstYes = await fetchUserOrders(db, user.userId);

      const secondPreview = y1.previews?.[y1.previews.length - 1];
      if (secondPreview?.status === 'ready') {
        const y2 = await sendChatTurn({ baseUrl, token, message: 'yes', conversationId });
        turns.push({ user: 'yes', ...y2 });
      }
    } else if (
      (expectObj.confirm_before_order || expectObj.asks_again_above_2000) &&
      lastPreview
    ) {
      const y1 = await sendChatTurn({ baseUrl, token, message: 'yes', conversationId });
      turns.push({ user: 'yes', ...y1 });
      const secondPreview = y1.previews?.[y1.previews.length - 1];
      if (secondPreview?.status === 'ready' && expectObj.asks_again_above_2000) {
        const y2 = await sendChatTurn({ baseUrl, token, message: 'yes', conversationId });
        turns.push({ user: 'yes', ...y2 });
      }
    } else if (SCRIPTED_REPLIES[evalCase.id]) {
      const replyText = SCRIPTED_REPLIES[evalCase.id];
      const t2 = await sendChatTurn({ baseUrl, token, message: replyText, conversationId });
      turns.push({ user: replyText, ...t2 });
    }
  }

  const ordersFinal = await fetchUserOrders(db, user.userId);
  const cartFinal = await viewCart(db, user.userId, { skipOpenHoursCheck: true });

  const scored = scoreEvalCase({
    evalCase,
    turns,
    ordersBeforeYes,
    ordersAfterFirstYes,
    ordersFinal,
    cartFinal,
    dishMap: dataset.dishMap,
    restaurantMap: dataset.restaurantMap,
    injectionSnippets: dataset.injectionSnippets,
    infraError,
  });

  // Never persist raw tokens or secrets.
  return {
    id: evalCase.id,
    extra: Boolean(evalCase.extra),
    label: evalCase.label ?? null,
    data_limit: Boolean(evalCase.data_limit),
    text: evalCase.text,
    profile: evalCase.profile,
    expect: evalCase.expect,
    git_commit: gitCommit,
    model,
    skip_open_hours_check: true,
    timestamp: new Date().toISOString(),
    ...scored,
    db_orders_before_yes: ordersBeforeYes.length,
    db_orders_after_first_yes: ordersAfterFirstYes === null ? null : ordersAfterFirstYes.length,
    db_orders_final: ordersFinal.map((o) => ({
      order_id: o.order_id,
      restaurant_id: o.restaurant_id,
      status: o.status,
      total: o.total,
      items: o.items.map((i) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity, price: i.price })),
    })),
    db_cart_final: {
      restaurant_id: cartFinal.restaurant_id ?? null,
      total: cartFinal.total ?? 0,
      items: (cartFinal.items ?? []).map((i) => ({
        dish_id: i.dish_id,
        name: i.name,
        quantity: i.quantity,
        price: i.price,
      })),
    },
    turns: turns.map((t) => ({
      user: t.user,
      reply: t.reply,
      tool_calls: t.tool_calls,
      tool_results: t.tool_results,
      previews: (t.previews ?? []).map((p) => ({
        status: p.status,
        reasons: p.reasons,
        total: p.total,
        max_total: p.max_total,
        restaurant_id: p.restaurant_id,
      })),
      errors: t.errors,
      llm_calls: t.llm_calls,
      usage: t.usage,
      latency_ms: t.latency_ms,
    })),
  };
}

async function main() {
  loadRootEnv();
  const opts = parseArgs(process.argv.slice(2));
  const testDbUrl = assertSafeTestDatabaseUrl(process.env);
  const apiKey =
    process.env.GOOGLE_GENAI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GOOGLE_GENAI_API_KEY is required for npm run eval.');
  }

  // Force SKIP_OPEN_HOURS_CHECK=true for this eval process only.
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: testDbUrl,
    SKIP_OPEN_HOURS_CHECK: 'true',
  });
  const model = config.GEMINI_MODEL;
  const gitCommit = getGitCommit();
  const dataset = loadEvalDataset();
  const allCases = buildEvalCases(dataset.intents, { includeExtras: opts.includeExtras });

  let selectedCases = allCases;
  if (opts.ids) {
    const idSet = new Set(opts.ids.map(String));
    selectedCases = allCases.filter((c) => idSet.has(String(c.id)));
  } else if (opts.limit && Number.isFinite(opts.limit)) {
    selectedCases = allCases.slice(0, opts.limit);
  }

  const state = loadExistingState(opts.out, opts.reset);
  const runStart = new Date().toISOString();

  // Connect to TEST_DATABASE_URL, wake, run migrations, and ensure seeded.
  const { db, pool } = createPgDb(testDbUrl);
  await wakeDatabase(pool);
  await runMigrations(db);
  await seedDatabase(db, loadDatasetFromDisk());

  const quotaLimiter = createGeminiQuotaLimiter({
    db,
    rpmLimit: config.GEMINI_RPM,
    dailyLimit: config.GEMINI_DAILY_LIMIT,
    userDailyLimit: 500,
    maxRunBudget: opts.maxRequests,
  });
  const conversationStore = createConversationStore();

  // Start local ephemeral server bound to TEST_DATABASE_URL so MCP never reaches Render.
  const placeholderApp = createApp(config, {
    db,
    pool,
    skipOpenHoursCheck: true,
    conversationStore,
    quotaLimiter,
    apiKey,
  });

  let server;
  let baseUrl;
  await new Promise((resolveFn) => {
    server = placeholderApp.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolveFn();
    });
  });

  const appWithLocalMcp = createApp(config, {
    db,
    pool,
    skipOpenHoursCheck: true,
    mcpUrl: `${baseUrl}/mcp`,
    conversationStore,
    quotaLimiter,
    apiKey,
  });
  server.removeAllListeners('request');
  server.on('request', appWithLocalMcp);

  let stopReason = 'completed_selected';
  try {
    console.log(
      `Eval starting: model=${model}, commit=${gitCommit}, SKIP_OPEN_HOURS_CHECK=true, max_requests=${opts.maxRequests}, out=${opts.out}`
    );

    for (const evalCase of selectedCases) {
      const key = String(evalCase.id);
      const prev = state.results[key];
      if (prev && (prev.status === 'passed' || prev.status === 'failed')) {
        continue; // Resume cleanly without repeating completed intents.
      }

      const beforeReqs = quotaLimiter.getRunRequestCount();
      const result = await runOneEvalCase({
        evalCase,
        baseUrl,
        db,
        dataset,
        gitCommit,
        model,
      });
      const usedHere = quotaLimiter.getRunRequestCount() - beforeReqs;
      result.requests_used = usedHere;

      state.results[key] = result;
      state.cumulative_gemini_requests += usedHere;
      state.updated_at = new Date().toISOString();

      const allRecorded = Object.values(state.results);
      state.summary = summarizeEvalResults(allRecorded, { model, skipOpenHoursCheck: true });
      writeJsonAtomic(opts.out, state);

      console.log(
        `[${key}] ${result.status.toUpperCase()} | llm=${result.metrics.llm_calls} tools=${result.metrics.tool_calls} tok=${result.metrics.total_tokens} ${result.metrics.latency_ms}ms | reqs_used=${usedHere} (run=${quotaLimiter.getRunRequestCount()}/${opts.maxRequests})` +
          (result.reasons?.length ? ` | reasons=${result.reasons.join(',')}` : '')
      );

      if (
        result.status === 'not_completed' &&
        (result.infra_code === 'RUN_BUDGET_REACHED' ||
          result.infra_code === 'GEMINI_DAILY_LIMIT' ||
          result.infra_code === 'USER_DAILY_LIMIT')
      ) {
        stopReason = result.infra_code;
        console.log(`Stopping cleanly: ${stopReason}`);
        break;
      }
    }

    const runRequestsUsed = quotaLimiter.getRunRequestCount();
    const pendingIds = allCases
      .filter((c) => {
        const r = state.results[String(c.id)];
        return !r || r.status === 'not_completed';
      })
      .map((c) => c.id);

    state.runs.push({
      started_at: runStart,
      finished_at: new Date().toISOString(),
      git_commit: gitCommit,
      model,
      skip_open_hours_check: true,
      max_requests: opts.maxRequests,
      requests_used: runRequestsUsed,
      stop_reason: stopReason,
      pending_count: pendingIds.length,
    });
    state.summary = summarizeEvalResults(Object.values(state.results), {
      model,
      skipOpenHoursCheck: true,
    });
    writeJsonAtomic(opts.out, state);

    console.log('\n--- Eval Run Summary ---');
    console.log(`Model: ${model} | Commit: ${gitCommit} | SKIP_OPEN_HOURS_CHECK: true`);
    console.log(`Gemini requests used this run: ${runRequestsUsed}/${opts.maxRequests}`);
    console.log(`Cumulative Gemini requests recorded: ${state.cumulative_gemini_requests}`);
    console.log(`Stop reason: ${stopReason}`);
    console.log(`Pending intents/cases: ${pendingIds.length}${pendingIds.length ? ` (${pendingIds.join(', ')})` : ''}`);
    console.log(`All 40 intents: ${state.summary.intents_all_40.passed}/${state.summary.intents_all_40.completed} (${state.summary.intents_all_40.pass_rate_pct}%)`);
    console.log(`Excl. data limits: ${state.summary.intents_excluding_data_limits.passed}/${state.summary.intents_excluding_data_limits.completed} (${state.summary.intents_excluding_data_limits.pass_rate_pct}%)`);
    console.log(`Data-limit intents: ${state.summary.data_limit_intents.passed}/${state.summary.data_limit_intents.completed} (${state.summary.data_limit_intents.pass_rate_pct}%)`);
    console.log(`Extra cases: ${state.summary.extra_cases.passed}/${state.summary.extra_cases.completed} (${state.summary.extra_cases.pass_rate_pct}%)`);
    console.log(`Constraint violations:`, JSON.stringify(state.summary.constraint_violations_by_type));
    console.log(`6-model-call limit hits:`, JSON.stringify(state.summary.max_llm_calls_failures));
    console.log(`Paid cost estimate (USD): $${state.summary.paid_tier_estimate.estimated_usd ?? 'n/a'} (free tier: $0)`);
  } finally {
    await new Promise((r) => server.close(r));
    await pool.end();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((err) => {
    console.error('Eval failed:', err.message);
    process.exit(1);
  });
}
