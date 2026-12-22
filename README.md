# Twiggy Genie

Food ordering backend, remote MCP server, and AI web agent (Genie).

Currently at **Phase 2: Database Schema and Seeding**.

## Workspace Layout

- `backend/` — Express 5 (ES modules) API server, shared root `.env` loader, Drizzle schema, SQL migrations (`backend/drizzle/`), and DB scripts (`backend/src/db/`)
- `web/` — React + Vite + Tailwind CSS v4 frontend (reads `VITE_*` vars from the project root `.env`)
- `data/` — Dataset v1 (`restaurants.json`, `dishes.json`, `intents.json`, CSVs, and dataset README)
- `docs/` — Project rules (`docs/PROJECT_RULES.md`) and verified package versions (`docs/VERSIONS.md`)
- `tests/` — Dataset integrity tests

## Prerequisites

- Node.js 22 or 24 (verified on Node `v24.24.0`)
- npm workspaces
- Neon Postgres database for live `db:migrate` / `db:seed` / `db:verify` (automated tests use in-process PGlite and require no database or `.env`)

## Setup

```bash
npm ci
```

To configure local environment variables (required for database scripts, not for `npm test`, `npm run build`, or `GET /health`):

```bash
cp .env.example .env
```

Both the backend server, DB scripts, and Vite read `.env` from the **project root** regardless of the working directory. Real environment variables always override `.env`.

See `.env.example` and `docs/VERSIONS.md` for all environment variables (including `GOOGLE_GENAI_API_KEY`, the primary env var read by `@google/adk@2.6.0`).

## Scripts

```bash
npm run dev          # Start backend (http://localhost:3001) and web (http://localhost:5173)
npm test             # Run Vitest unit, dataset, env, and PGlite DB tests (no .env needed)
npm run build        # Syntax-check backend files and build web production bundle
npm run db:generate  # Generate Drizzle SQL migrations from backend/src/db/schema.js
npm run db:migrate   # Apply committed migrations to DATABASE_URL
npm run db:seed      # Validate data/*.json with Zod and idempotently upsert in one transaction
npm run db:verify    # Read-only verification summary from DATABASE_URL
```

## Notes

- `restaurants.description` is untrusted dataset text and must never be returned by MCP tools or included in model context.
- Automated tests never load the real `.env` or connect to Neon.
- No destructive reset or drop scripts exist.

## Rules

See [docs/PROJECT_RULES.md](docs/PROJECT_RULES.md) for constraints that apply to all phases.
