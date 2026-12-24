# Twiggy Genie

Food ordering backend, remote MCP server, and AI web agent (Genie).

Currently at **Phase 7: Genie Agent (Backend Only) and Gemini Quota Guardrails**.

## Web App (`web/`, Vercel)

- Routes: `/login`, `/signup`, `/profile` (signed-out users redirect to `/login`; signed-in users redirect to `/profile`).
- Reads only `VITE_API_URL` from the root `.env` (trailing slash stripped). Vercel builds fail loudly if `VITE_API_URL` is unset.
- `web/vercel.json` rewrites all routes to `/index.html` for client-side routing.
- Wakes the backend with `GET /health` on load, shows a waking-up notice after 3 seconds, uses a 120-second timeout, never retries signup automatically, and handles `401` by clearing the session token and redirecting to `/login`.
- Optional location coordinates use browser geolocation (`Use my current location` / `Clear location`), keep saved coordinates on other edits, and clear them automatically when the city changes.
- To deploy on Vercel: set **Root Directory** to `web`, **Environment Variable** `VITE_API_URL=https://<your-render-url>`, and ensure `WEB_ORIGIN` on Render matches your Vercel URL exactly.

## Workspace Layout

- `backend/` — Express 5 (ES modules) API server, shared root `.env` loader, Drizzle schema & migrations, pure helpers (`lib/`), Zod schemas (`schemas/`), service modules (`services/`), thin Express routes (`routes/`), stateless MCP server (`mcp/`), and live smoke script (`scripts/smokeLive.js`)
- `web/` — React + Vite + Tailwind CSS v4 frontend (reads `VITE_*` vars from the project root `.env`)
- `data/` — Dataset v1 (`restaurants.json`, `dishes.json`, `intents.json`, CSVs, and dataset README)
- `docs/` — Project rules (`docs/PROJECT_RULES.md`) and verified package versions (`docs/VERSIONS.md`)
- `tests/` — Dataset integrity tests

## Prerequisites

- Node.js 22 or 24 (verified on Node `v24.24.0`)
- npm workspaces
- Neon Postgres database for live server & `db:*` scripts (automated unit/API/MCP tests use in-process PGlite and require no database or `.env`)
- Separate Neon test branch (`TEST_DATABASE_URL`) for `npm run test:concurrency`

## Setup

```bash
npm ci
cp .env.example .env
```

Both the backend server, DB scripts, and Vite read `.env` from the **project root** regardless of the working directory. Real environment variables always override `.env`.

See `.env.example` and `docs/VERSIONS.md` for all environment variables.

## Scripts

```bash
npm run dev               # Start backend (http://localhost:3001) and web (http://localhost:5173)
npm start                 # Production start (listens on 0.0.0.0 and PORT; requires DATABASE_URL when NODE_ENV=production)
npm test                  # Run Vitest unit, dataset, env, retry, PGlite DB, and Phase 3/4/5 tests
npm run test:concurrency  # Run real Postgres concurrency checks against TEST_DATABASE_URL
npm run smoke:live        # Run live MCP smoke check against BASE_URL
npm run genie:models      # List models for GOOGLE_GENAI_API_KEY and send 1 tool-call probe to GEMINI_MODEL
npm run build             # Syntax-check backend files and build web production bundle
npm run db:generate       # Generate Drizzle SQL migrations from backend/src/db/schema.js
npm run db:migrate        # Wake DB and apply committed migrations to DATABASE_URL
npm run db:seed           # Wake DB, validate data/*.json with Zod, and upsert in one transaction
npm run db:verify         # Wake DB and print read-only verification summary
```

## Remote MCP Server (`/mcp`)

- **Endpoint**: `POST https://<your-backend-host>/mcp` (locally: `http://localhost:3001/mcp`)
- **Transport**: Stateless Streamable HTTP (no sessions; `GET` and `DELETE` return `405`).
- **Authentication**: `Authorization: Bearer <token>` (missing/invalid/expired/logged-out returns `401` with `WWW-Authenticate: Bearer`).
- **Origin policy**: Requests with no `Origin` header are accepted; disallowed `Origin` headers return `403`.
- **Tools (10)**: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `update_cart_item`, `remove_from_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
- None of the tools accept a user id or return `restaurants.description`.

### Getting a Test Token

```bash
curl -s -X POST http://localhost:3001/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response (`200 OK`, includes `RateLimit-Remaining` header):

```json
{"token":"<opaque-bearer-token>"}
```

### MCP Inspector Setup

1. Launch MCP Inspector: `npx @modelcontextprotocol/inspector`
2. Select transport: **Streamable HTTP**
3. URL: `http://localhost:3001/mcp` (or `https://<your-render-url>/mcp`)
4. Add header: `Authorization: Bearer <token>`
5. Connect and inspect all 10 tools.

### Cursor Setup (`mcp.json`)

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://<your-render-url>/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

### Live Smoke Test

```bash
BASE_URL=https://<your-render-url> npm run smoke:live
```

## Production Environment Variables (Render)

Set on Render (never put `TEST_DATABASE_URL` on Render):

- `NODE_ENV=production`
- `PORT` (provided by Render automatically)
- `DATABASE_URL` (required in production; Neon URL with `sslmode=verify-full`)
- `WEB_ORIGIN` (allowed frontend origin for CORS and browser `/mcp` Origin checks)
- `EVAL_TOKEN_TTL_DAYS=90`
- `SKIP_OPEN_HOURS_CHECK=false` (keep `false` by default; only exact `"true"` skips IST hours; `is_open: false` is always enforced)
- `SIMULATOR_SPEED=1`
- `SESSION_SECRET` (optional for eval tokens; reserved for session config)
- `GEMINI_MODEL=gemini-3.5-flash-lite`
- `GOOGLE_GENAI_API_KEY` (required for `/api/chat`; server still starts without it and returns `503`)
- `MCP_URL` (optional; defaults to `http://127.0.0.1:<PORT>/mcp`)
- `GEMINI_RPM=12` (sliding 60-second window)
- `GEMINI_DAILY_LIMIT=450` (persistent DB counter, resets midnight Pacific Time)
- `GENIE_USER_DAILY_MESSAGES=30` (persistent per-user daily message limit for model turns)

## Genie Agent (`POST /api/chat`)

- Streams Server-Sent Events (SSE) over `POST /api/chat` with `Authorization: Bearer <token>` and body `{ message, conversation_id? }`.
- Events: `conversation`, `waiting`, `text`, `tool_call`, `tool_result`, `cart`, `preview`, `order`, `error`, `done`. Sends `: heartbeat` comments every 15 seconds.
- Reaches tools exclusively through per-request `McpToolset` against `/mcp` using the user's bearer token.
- `place_order` is excluded from the model's tools AND denied in `beforeToolCallback`. Model cannot pass `acknowledgement_id`.
- Only a clear yes (`yes`, `confirm`, `go ahead`, `place it`, `haan`, etc.) executes the pending `preview_order` acknowledgement or `place_order` directly in code — using **0 model calls** and bypassing quota limits. High-value (> Rs 2000) or over-budget orders require **two separate yeses**.

## Rules

See [docs/PROJECT_RULES.md](docs/PROJECT_RULES.md) for constraints that apply to all phases.
