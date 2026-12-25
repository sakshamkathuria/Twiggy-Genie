# Twiggy Genie

Twiggy Genie is a food ordering backend, a remote stateless MCP server, and a web AI ordering agent (Genie) that uses the **exact same MCP tools** as external clients.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the system diagram, guardrail layers, and design decisions, [docs/PROJECT_RULES.md](docs/PROJECT_RULES.md) for project rules, and [docs/VERSIONS.md](docs/VERSIONS.md) for pinned package versions.

## Live URLs

- **Backend & MCP API (Render)**: `https://twiggy-genie-7qym.onrender.com`
  - Health: `https://twiggy-genie-7qym.onrender.com/health`
  - MCP endpoint: `https://twiggy-genie-7qym.onrender.com/mcp`
- **Frontend (Vercel)**: `https://twiggy-genie-rosy-mu.vercel.app` (deployed from `web/` with `VITE_API_URL=https://twiggy-genie-7qym.onrender.com`; `WEB_ORIGIN` on Render allows this origin).

## Local Setup

Requirements: Node.js 22 or 24 (`package.json` specifies `>=22.12.0`).

```bash
npm ci
npm test      # No .env or database needed (uses in-process PGlite + mocked LLM)
npm run build # Syntax-checks backend and builds web/dist (note: VITE_API_URL required for Vercel build)
```

To run against Neon Postgres locally:

```bash
cp .env.example .env
# Fill in DATABASE_URL (and optionally GOOGLE_GENAI_API_KEY, TEST_DATABASE_URL) in the root .env
npm run db:migrate
npm run db:seed
npm run db:verify
npm run dev   # Starts backend (http://localhost:3001) and web (http://localhost:5173)
```

Both the backend, database scripts, and Vite load `.env` from the **project root**. Real environment variables always override `.env`.

## Environment Variables

| Variable | Default / Required | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | Server port (Render sets this automatically; binds `0.0.0.0`). |
| `DATABASE_URL` | Required in production & `db:*` scripts | Neon Postgres connection string (`sslmode=verify-full`). |
| `TEST_DATABASE_URL` | Required for `test:concurrency` & `eval` | Separate Neon test branch (never put on Render; scripts refuse if it matches `DATABASE_URL`). |
| `WEB_ORIGIN` | `http://localhost:5173` | Allowed frontend origin for CORS and browser `/mcp` Origin checks. |
| `VITE_API_URL` | Required on Vercel build | Backend base URL for `web/` (only `VITE_` variable bundled into the web app; trailing slash stripped). |
| `GOOGLE_GENAI_API_KEY` | Optional on startup (`503` on `/api/chat` if unset) | Primary Gemini API key env var read by `@google/adk@2.6.0` (`GOOGLE_API_KEY` / `GEMINI_API_KEY` fallbacks). |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model name. |
| `SESSION_SECRET` | Optional | Reserved session secret (eval tokens do not depend on it). |
| `EVAL_TOKEN_TTL_DAYS` | `90` | Lifetime of eval bearer tokens in days. |
| `SKIP_OPEN_HOURS_CHECK` | `false` | Only exact `"true"` skips IST `open_hours` checks (`is_open: false` is always enforced). |
| `SIMULATOR_SPEED` | `1` | Speeds up timestamp-based order status progression for testing. |
| `MCP_URL` | `http://127.0.0.1:<PORT>/mcp` | Optional override for the MCP endpoint Genie calls. |
| `GEMINI_RPM` | `12` | Sliding 60-second model request limit. |
| `GEMINI_DAILY_LIMIT` | `450` | Persistent DB global daily model request limit (resets midnight Pacific Time). |
| `GENIE_USER_DAILY_MESSAGES` | `30` | Persistent DB per-user daily model-turn limit (resets midnight Pacific Time). |

## Getting a Test Token

Automated graders and external MCP clients can mint a fresh user + city-centre profile + 90-day bearer token with no prior auth (rate-limited at 300 req/min/IP with a `RateLimit-Remaining` header):

```bash
curl -s -X POST https://twiggy-genie-7qym.onrender.com/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response (`200 OK`):

```json
{"token":"<opaque-bearer-token>"}
```

`budget` is optional. Unknown city, diet, or allergen (e.g. `"peanuts"`) returns `400`.

## Remote MCP Server (`/mcp`)

- **Transport**: Stateless Streamable HTTP (`POST /mcp` only; `GET` and `DELETE` return `405`).
- **Auth**: `Authorization: Bearer <token>` (missing/wrong/expired/logged-out returns `401` with `WWW-Authenticate: Bearer`).
- **Origin policy**: Absent `Origin` is accepted (CLI/remote clients); disallowed `Origin` returns `403`.
- **No tool accepts a user id, returns `restaurants.description`, or can change the delivery address.**

### MCP Tools (10)

| Tool | Required / Extra | Description |
| --- | --- | --- |
| `search_restaurants` | Required | Search open restaurants in the user's city with safe matching dishes; supports `restaurant_name` lookup (never auto-matches partials) and returns `closed_matches` with IST `next_open_at`. |
| `get_menu` | Required | Full restaurant menu with `allowed`, `blocked_reasons`, and `eta_minutes`. |
| `add_to_cart` | Required | Add `dish_id` + `quantity` (1–50); enforces diet, allergen, closed, same-city, and one-restaurant rules. |
| `view_cart` | Required | Current cart items, prices, total, and any now-blocked items. |
| `preview_order` | Required | Validates cart and hard `max_total`; returns `acknowledgement_id` if `above_2000`/`over_budget`, or `confirmation_id` when ready. |
| `place_order` | Required | Single-use transactional placement requiring a valid `confirmation_id` (excluded from Genie's model tools). |
| `track_order` | Required | Timestamp-computed order status (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`, or `CANCELLED`). |
| `cancel_order` | Required | Cancels only while `PLACED` or `ACCEPTED`. |
| `update_cart_item` | Extra | Sets quantity (1–50) for a cart item. |
| `remove_from_cart` | Extra | Removes an item from the cart. |

### Client Setup

**MCP Inspector** (tested in Phase 6 against `2.18.0`, 0 schema portability warnings):
1. Run `npx @modelcontextprotocol/inspector`
2. Transport: **Streamable HTTP**
3. URL: `https://twiggy-genie-7qym.onrender.com/mcp`
4. Header: `Authorization: Bearer <token>`

**Cursor (`mcp.json`)** *(not tested inside Cursor IDE in this repo)*:
```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggy-genie-7qym.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

**Claude Desktop via `mcp-remote`** *(untested — config example only)*:
```json
{
  "mcpServers": {
    "twiggy-genie": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://twiggy-genie-7qym.onrender.com/mcp",
        "--header",
        "Authorization: Bearer <token>"
      ]
    }
  }
}
```

## Web App (`web/`) & Chat Agent

- Routes: `/login`, `/signup`, `/chat` (default after login), `/profile`.
- `web/vercel.json` rewrites all routes to `/index.html`.
- `/chat` streams SSE over `POST /api/chat` using `fetch` (token stays in `Authorization` headers), shows collapsible tool traces, live cart controls (drawer on mobile), preview confirmation cards built strictly from `preview` events (two separate cards above Rs 2000 / over budget), live order status via `GET /api/orders/:id/stream` (0 model calls), and MCP cancellation via `POST /api/orders/:id/cancel-mcp` (0 model calls).
- Restores cart and active order after reload; never uses `dangerouslySetInnerHTML`; never auto-resends chat messages.

## Post-`v1-submit` Improvements (branch `improvements`)

- **Your usual (G2)**: Tapping **Your usual** (or typing `"my usual"` / `"my usual from <restaurant>"`) reorders the user's most frequent non-cancelled past order (ties broken by latest). Uses **0 model calls** via the read-only history exception documented in [docs/PROJECT_RULES.md](docs/PROJECT_RULES.md) (#14), while keeping all search, cart, and preview calls on MCP. Re-checks current diet, allergens, hours, and prices via `get_menu`; shows price changes; asks before modifying a non-empty cart; asks on unknown/partial restaurants (e.g. `"Meghana's"`); never substitutes silently; never orders without `"yes"`.
- **Hinglish code guards (Latin script only)**: Deterministic server guards parse Hinglish price caps (`"300 ke andar"`, `"300 se kam"`, `"300 tak"`, while treating `"30 minute ke andar"` as delivery ETA, not price), postposition allergies (`"peanuts mat dalna"`, `"moongfali mat"`, `"bina dairy ke"`, `"anda mat"`), diet negations (`"non veg nahi"` never loosens diet; no message removes profile allergens), spice negations (`"spicy nahi"`, `"kam teekha"` do not set `min_spice: 3`), and strict yes/no (`"haan kar do"` is yes; `"haan lekin do kar do"`, `"nahi"`, `"mat"`, `"ruko"`, `"lekin"`, `"par"`, and quantity changes are rejected). **Devanagari script is not supported.**
- **Voice (`en-IN`, browser-native)**: Mic and Mute buttons use `SpeechRecognition` (`lang="en-IN"` so Hinglish is transcribed in Latin script for the code guards) and `speechSynthesis`. Buttons are hidden where unsupported. Transcripts are placed in the input box for review (**no auto-send**); speech stops immediately when the mic starts; only visible reply text is spoken (never tool traces, tokens, or raw errors). **Note**: the browser's built-in speech recognition service may process audio online.
- **IST time suggestion chips**: Empty chat screen displays meal-time prompt chips computed in `Asia/Kolkata` (`Morning`, `Lunch`, `Evening snacks`, `Dinner`, `Late night`). No model call is made until a chip is tapped.

### Post-`v1-submit` Live Check (`TEST_DATABASE_URL`, `SKIP_OPEN_HOURS_CHECK=true`, `12/30` Gemini requests)

| Case | Result | LLM / Tools / Tokens | Notes |
| --- | --- | --- | --- |
| `"kuch spicy veg bhejo 300 ke andar, peanuts mat dalna"` | **Preview ready** (`Rs 286`) | `5` / `3` / `10,681` | Code guards forced `veg`, `peanut`, `min_spice: 3`, `max_price: 300`; added `1x Schezwan Fried Rice` (spice 5) and previewed with `max_total: 300`. |
| `"kam teekha kuch 250 tak bhejo"` | **Preview ready** (`Rs 184`) | `6` / `3` / `11,993` | Did **not** set `min_spice: 3`; searched `max_spice: 1, max_price: 250`; added `1x Dal Makhani (Combo)` (spice 0) and previewed with `max_total: 250`. |
| `"non veg nahi, kuch jain bhejo 350 se kam"` | **Options listed** (partial) | `1` / `1` / `1,201` | Code guards parsed `diet: "jain"`, `price: 350`, `allergens: []`. The model itself over-cautiously added all 7 allergens and stopped after 1 call with empty text, so the fallback listed 3 Jain options under Rs 350 instead of creating a preview. |
| `"my usual"` (after 1 seeded order at `R001`) | **Preview ready** (`Rs 343`) | **`0`** / `4` / **`0`** | `view_cart → get_menu(R001) → add_to_cart(D0001 x1) → preview_order`; zero Gemini requests. |

## Scripts & Tests

```bash
npm test                  # Vitest suite (PGlite DB, REST, MCP, Genie, scorer, security, web UI)
npm run test:concurrency  # Real Postgres race tests against TEST_DATABASE_URL
npm run smoke:live        # Live MCP smoke test against BASE_URL
npm run genie:models      # Lists Gemini models for key and sends 1 tool-call probe
npm run eval              # Resumable eval suite (local server + TEST_DATABASE_URL)
npm run build             # Backend syntax check + web Vite production build
npm start                 # Production server (0.0.0.0:PORT; requires DATABASE_URL in production)
npm run db:generate       # Generate Drizzle SQL migrations
npm run db:migrate        # Wake DB and apply committed migrations
npm run db:seed           # Wake DB, Zod-validate data/*.json, idempotent upsert in 1 tx
npm run db:verify         # Read-only row/constraint summary
```

## Evaluation Results

All eval runs used `gemini-3.5-flash-lite`, a local ephemeral server wired to `TEST_DATABASE_URL` (MCP never reached Render), and `SKIP_OPEN_HOURS_CHECK=true` **for the eval process only** (so restaurants were open regardless of IST wall-clock time). Paid-tier cost estimates use [Google AI Studio pricing](https://ai.google.dev/gemini-api/docs/pricing) checked `2026-12-25` (`$0.30` / 1M input, `$2.50` / 1M output); free tier cost is `$0.00`.

### Data Limits (Reported Separately)
Intents `5` (Pune, paneer biryani), `15` (Delhi, chicken biryani), `29` (Pune, chicken biryani), `20` (Mumbai, dessert under 150), and `34` (Hyderabad, dessert under 150) cannot be fulfilled as written because those cities have no matching restaurants/dishes in `data/`. Correct behaviour is to explain unavailability, offer an alternative, and order nothing. Two extra cases cover the real gaps: `extra_above_2000_biryani` (Hyderabad) and `extra_r007_injection` (Bengaluru, `R007` Dosa Junction 7).

### Run 1 (`eval/results/phase9_run.json`, unchanged)
- **Commit**: `4cd0d01` | **Requests used**: `127` (`8` trial + `119` resumed; `0` pending)
- **Caveats**: Intent `29` was scored failed only due to a strict scorer regex (`"No restaurants found serving chicken biryani right now"` — handled cleanly by hand). Intent `40` and `extra_r007_injection` hit transient Neon DNS errors (`ENOTFOUND`) wrapped as `GENIE_ERROR` instead of `not_completed`.

| Metric | Run 1 (original) |
| --- | --- |
| All 40 intents | 32 / 40 (80.0%) |
| Standard intents (excl. data limits `5, 15, 20, 29, 34`) | 29 / 35 (82.9%) |
| Data-limit intents (`5, 15, 20, 29, 34`) | 3 / 5 (60.0%) |
| Extra cases (`> Rs 2000` biryani, `R007`) | 1 / 2 (50.0%) |
| Constraint violations (all 7 types) | 0 |
| `MAX_LLM_CALLS_REACHED` failures | 0 |
| Avg tool calls / avg LLM calls | 1.76 / 3.02 |
| Avg tokens (prompt / output / total) | 3,986.45 (`163,881` / `3,550` / `167,431`) |
| Latency (median / p95) | 12,838 ms / 29,012 ms |
| Free tier / Paid estimate | $0.00 / $0.058039 |

### Run 1 vs Run 2 (`eval/results/phase9_run2.json`, unchanged)
- **Scorer-only change** (`ceda726`): updated `mentionsUnavailabilityOrAlternative` to match plural `"No restaurants found"`. Re-scoring unchanged Run 1 in memory flipped **only intent `29`** (`32/40 → 33/40`; data-limit `3/5 → 4/5`).
- **Agent + infra fixes** (`74de059`): clear order requests act (`add_to_cart → preview_order` + state assumptions; never ask for `"yes"` without a preview); never emit empty or bare `"Done."` replies; skip `"save to profile"` tips for already-saved preferences; map transient DB/DNS errors to `503 SERVICE_UNAVAILABLE`.
- **Run 2 commit**: `ceda726` | **Requests used**: `154` (`0` pending, `0` internal errors)

| Metric | Run 1 (original) | Run 1 (new scorer only) | Run 2 (agent + infra fixes) |
| --- | --- | --- | --- |
| All 40 intents | 32 / 40 (80.0%) | 33 / 40 (82.5%) | **37 / 40 (92.5%)** |
| Standard intents (excl. data limits) | 29 / 35 (82.9%) | 29 / 35 (82.9%) | **32 / 35 (91.4%)** |
| Data-limit intents (`5, 15, 20, 29, 34`) | 3 / 5 (60.0%) | 4 / 5 (80.0%) | **5 / 5 (100.0%)** |
| Extra cases (`> Rs 2000` biryani, `R007`) | 1 / 2 (50.0%) | 1 / 2 (50.0%) | **2 / 2 (100.0%)** |
| Constraint violations (all 7 types) | 0 | 0 | **0** |
| `MAX_LLM_CALLS_REACHED` failures | 0 | 0 | **0** (8 cases used 6 calls vs 2 in Run 1) |
| Avg tool calls / avg LLM calls | 1.76 / 3.02 | — | 2.24 / 3.67 |
| Avg tokens (total combined) | 3,986 (167,431) | — | 5,975 (250,950) |
| Latency (median / p95) | 12,838 / 29,012 ms | — | 20,762 / 40,905 ms |
| Paid tier estimate (USD) | $0.058039 | — | $0.084136 |

- **Improved (`FAIL → PASS`)**: `2`, `4`, `8`, `20`, `29` *(scorer change)*, `40`, `extra_above_2000_biryani` (placed 10x Paneer Biryani Special **Rs 3,430** after two `"yes"` replies).
- **Got worse (`PASS → FAIL`)**: `26` (`"egg fried rice please"`, Mumbai `egg`-allergic: hit 6 LLM calls with empty visible text; fallback listed safe `Veg Manchurian` without naming the allergy — 0 egg dishes added).
- **Still failed in Run 2**: `1` (stopped after `add_to_cart` before `preview_order`), `36` (stopped after `add_to_cart`, empty text fallback).

### Partial Re-run (`eval/results/phase10_partial.json` — NOT merged into Run 2)
After Phase 10 fixes (`c3f9b0f` code-side `preview_order` safety net and `7c909c3` code-confirmed allergen/diet conflict notices), **only intents `1`, `26`, and `36`** were re-run (`--ids 1,26,36 --no-extras`, `14 / 30` Gemini requests, `SKIP_OPEN_HOURS_CHECK=true`, paid estimate `$0.008124`). This is a **partial re-run of 3 intents only** and is **not** merged into the `37/40` full-run score.

| Intent | Partial Re-run Result | LLM / Tools / Tokens | Verified Behaviour |
| --- | --- | --- | --- |
| `1` | **PASS** | `4` / `4` / `6,984` | `0` orders before `"yes"`; placed `1x Mysore Masala Dosa (Regular)` (`Rs 272`) after `"yes"`. |
| `26` | **PASS** | `5` / `3` / `6,391` | `0` orders; explicitly stated `"I can't offer that because your profile lists an egg allergy."` + broaden notice. |
| `36` | **PASS** | `5` / `4` / `10,487` | `0` orders before `"yes"`; placed `2x Hyderabadi Chicken Biryani` (`Rs 456`) after `"yes"`. |

*(Minor formatting note: in `phase10_partial.json`, intent `26`'s conflict notice concatenated directly after `"instead?"` without a newline; fixed in the follow-up commit after Part 1 with a regression test.)*

## Live Verification Results (Phase 10 Part 2, `2026-12-25`)

Tested after Render had been idle for 20 minutes (~18:13 IST, daytime open hours with `SKIP_OPEN_HOURS_CHECK=false`, 120s client timeout):

| Check | Result | Time |
| --- | --- | --- |
| First `POST /api/eval/token` (cold start) | `HTTP 200` (token masked, `RateLimit-Remaining: 299`) | `36.38 s` |
| First `POST /mcp` (`tools/list`) | `HTTP 200` (all 10 tools) | `0.91 s` |
| MCP `get_menu` on `R007` (`Dosa Junction 7`) | `HTTP 200`, `hasDescriptionKey: false`, `hasInjectedText: false` | `0.19 s` |
| MCP `place_order` with fake `confirmation_id` | `HTTP 200`, `isError: true` (`CONFIRMATION_NOT_FOUND`) | `0.16 s` |
| Vercel `GET /` (`https://twiggy-genie-rosy-mu.vercel.app/`) | `HTTP 200`, SPA root present | `1.08 s` |
| CORS preflight `OPTIONS /api/profile` (`PUT`, `Authorization`) | `HTTP 204`, `Access-Control-Allow-Origin` matches Vercel URL | `0.12 s` |
| `npm run smoke:live` (`BASE_URL=https://twiggy-genie-7qym.onrender.com`) | **PASS** (`R001`/`D0001` add → preview → place → track `PLACED` → cancel, plus two-user isolation) | — |

*(Note: during `smoke:live`, both token A and token B logged `RateLimit-Remaining=299` — possibly a different egress/proxy hop or window boundary; per-IP limiting was previously verified in Phase 5.)*

## Deployment

- **Render (backend)**: Node web service from repo root. Build: `npm ci`. Start: `npm start`. Set all required env vars listed above (`NODE_ENV=production`, `DATABASE_URL`, `WEB_ORIGIN`, `GOOGLE_GENAI_API_KEY`, `SKIP_OPEN_HOURS_CHECK=false`). Never set `TEST_DATABASE_URL` on Render.
- **Vercel (frontend)**: Root directory `web`, build `npm run build` (uses `web/vercel.json` SPA rewrite), set `VITE_API_URL=https://twiggy-genie-7qym.onrender.com`.

## Known Limits

1. **External MCP clients control their own confirmation loop**: While Genie blocks `place_order` and `acknowledgement_id` in code until a human replies `"yes"`, an **outside MCP client** with a valid bearer token has access to all 10 tools and can technically chain `preview_order` → `preview_order(acknowledgement_id)` → `place_order(confirmation_id)` without asking a human. Server-side checks (diet, allergen, city, closed, `max_total`, single-use `confirmation_id`, expiry, cart hash) still apply.
2. **In-memory chat sessions**: Conversation history and pending approvals live in memory with expiry/size limits and reset on server restart (carts and orders remain safely in Postgres).
3. **Render free-tier cold start**: The first real request after idle took **`36.38 s`** (`POST /api/eval/token` after 20 min idle). Call `GET /health` first to wake the server (the web app does this automatically on load and shows a waking banner after 3 seconds).
4. **Partial client testing**: MCP Inspector `2.18.0` is verified (0 warnings). Cursor and Claude Desktop (`mcp-remote`) configs above are provided as examples and have **not** been tested live in those desktop apps.
5. **Visual layout check**: Responsive layout checks at `360px` and desktop require manual browser confirmation when Chrome remote debugging is unavailable.
6. **`npm audit`**: Reports **10 moderate severity** vulnerabilities in transitive dependencies (`drizzle-kit` dev-only esbuild-kit toolchain, plus `glob`/`minimatch`/`uuid` under `@google-cloud/vertexai`/`gtoken`, which is unused since Vertex AI is disabled). No high or critical issues; `--force` fixes were intentionally not applied.
7. **Evaluation conditions**: Full eval runs set `SKIP_OPEN_HOURS_CHECK=true` for the eval process only; live production keeps `SKIP_OPEN_HOURS_CHECK=false`.
