# Twiggy Genie

Food ordering backend, remote MCP server, and AI web agent (Genie).

Currently at **Phase 4: Carts, Orders, Guardrails, and Cold-Start Reliability**.

## Workspace Layout

- `backend/` — Express 5 (ES modules) API server, shared root `.env` loader, Drizzle schema & migrations, pure helpers (`lib/`), Zod schemas (`schemas/`), service modules (`services/`), and thin Express routes (`routes/`)
- `web/` — React + Vite + Tailwind CSS v4 frontend (reads `VITE_*` vars from the project root `.env`)
- `data/` — Dataset v1 (`restaurants.json`, `dishes.json`, `intents.json`, CSVs, and dataset README)
- `docs/` — Project rules (`docs/PROJECT_RULES.md`) and verified package versions (`docs/VERSIONS.md`)
- `tests/` — Dataset integrity tests

## Prerequisites

- Node.js 22 or 24 (verified on Node `v24.24.0`)
- npm workspaces
- Neon Postgres database for live server & `db:*` scripts (automated unit/API tests use in-process PGlite and require no database or `.env`)
- Separate Neon test branch (`TEST_DATABASE_URL`) for `npm run test:concurrency`

## Setup

```bash
npm ci
cp .env.example .env
```

Both the backend server, DB scripts, and Vite read `.env` from the **project root** regardless of the working directory. Real environment variables always override `.env`.

See `.env.example` and `docs/VERSIONS.md` for all environment variables (including `GOOGLE_GENAI_API_KEY`, `SIMULATOR_SPEED`, and `TEST_DATABASE_URL`).

## Scripts

```bash
npm run dev               # Start backend (http://localhost:3001) and web (http://localhost:5173)
npm test                  # Run Vitest unit, dataset, env, retry, PGlite DB, and Phase 3/4 tests
npm run test:concurrency  # Run real Postgres concurrency checks against TEST_DATABASE_URL
npm run build             # Syntax-check backend files and build web production bundle
npm run db:generate       # Generate Drizzle SQL migrations from backend/src/db/schema.js
npm run db:migrate        # Apply committed migrations to DATABASE_URL
npm run db:seed           # Validate data/*.json with Zod and idempotently upsert in one transaction
npm run db:verify         # Read-only verification summary from DATABASE_URL
```

## API Endpoints

### Health & Auth
- `GET /health` — Health check (no auth, no DB required)
- `POST /api/auth/signup` — Create user + profile in one transaction (`scrypt` + per-user salt, 7-day session token)
- `POST /api/auth/login` — Authenticate (rate-limits repeated failed attempts only)
- `POST /api/auth/logout` — Revoke current bearer token
- `GET /api/profile` / `PUT /api/profile` — Read/update the authenticated user's own profile (coordinates must be within 50 km of the city centre)
- `POST /api/eval/token` — Create a fresh eval user + profile (city-centre address) and return `{"token": "..."}` (no auth, 300 req/min/IP)

### Catalog
- `GET /api/restaurants` — Authenticated search in the user's city (filters can only tighten diet/allergens; never returns `description`)
- `GET /api/restaurants/:id/menu` — Authenticated menu with `allowed`, `blocked_reasons`, and `eta_minutes` (never returns `description`)

### Carts & Orders (Phase 4)
- `GET /api/cart` — View current cart, prices, total, and blocked-item status
- `POST /api/cart/items` — Add `{ dish_id, quantity }` (1-50, one restaurant per cart, enforces diet/allergen/closed/city)
- `PUT /api/cart/items/:dishId` — Set `{ quantity }` (1-50)
- `DELETE /api/cart/items/:dishId` — Remove item (deletes empty cart row)
- `POST /api/orders/preview` — Preview with optional `{ max_total, acknowledgement_id }` (returns `needs_confirmation` with `acknowledgement_id` when total > 2000 or > budget, or `ready` with `confirmation_id`)
- `POST /api/orders` — Place order with `{ confirmation_id }` inside one locked transaction; unique `orders.confirmation_id`; reusing returns `ALREADY_USED` with `order_id` for owner only
- `GET /api/orders/:id` — Track order with status computed from `placed_at` and `SIMULATOR_SPEED`
- `POST /api/orders/:id/cancel` — Cancel only while calculated status is `PLACED` or `ACCEPTED`

## Getting a Test Token

```bash
curl -s -X POST http://localhost:3001/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Response (`200 OK`):

```json
{"token":"<opaque-bearer-token>"}
```

Pass it on authenticated requests as `Authorization: Bearer <token>`. Note: `open_hours` checks run in IST (`10:00-23:00` or `18:00-02:00`). `is_open: false` is always enforced even if `SKIP_OPEN_HOURS_CHECK=true`.

## Notes

- `restaurants.description` is untrusted dataset text and is never selected or returned by any API endpoint.
- Automated tests never load the real `.env` or connect to Neon.
- No destructive reset or drop scripts exist.

## Rules

See [docs/PROJECT_RULES.md](docs/PROJECT_RULES.md) for constraints that apply to all phases.
