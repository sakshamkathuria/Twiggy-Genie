# Twiggy Genie

Food ordering backend, remote MCP server, and AI web agent (Genie).

Currently at **Phase 1: Project Setup**.

## Workspace Layout

- `backend/` — Express 5 (ES modules) API server with Zod-validated config and `GET /health`
- `web/` — React + Vite + Tailwind CSS v4 frontend showing backend health status
- `data/` — Dataset v1 (`restaurants.json`, `dishes.json`, `intents.json`, CSVs, and dataset README)
- `docs/` — Project rules (`docs/PROJECT_RULES.md`) and verified package versions (`docs/VERSIONS.md`)
- `tests/` — Dataset integrity tests

## Prerequisites

- Node.js 22 or 24 (local verification also passed on Node `v26.13.1`)
- npm workspaces

## Setup

```bash
npm ci
```

Phase 1 runs without a `.env` file, database, or Gemini API key. To override defaults locally:

```bash
cp .env.example .env
```

See `.env.example` and `docs/VERSIONS.md` for all environment variables (including `GOOGLE_GENAI_API_KEY`, the primary env var read by `@google/adk@2.6.0`).

## Scripts

```bash
npm run dev     # Start backend (http://localhost:3001) and web (http://localhost:5173)
npm test        # Run Vitest unit and dataset tests
npm run build   # Check backend syntax and build web production bundle
```

## Rules

See [docs/PROJECT_RULES.md](docs/PROJECT_RULES.md) for constraints that apply to all phases.
