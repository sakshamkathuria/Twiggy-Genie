# Versions and SDK Verification

Verified on **2026-12-23** against the npm registry and installed packages in `node_modules/`.
All direct dependencies use exact pins (no `^` or `~`) with `package-lock.json` committed.

## Runtime Environment

| Tool | Requirement | Local Machine | Notes |
| --- | --- | --- | --- |
| Node.js | 22 or 24 | `v24.24.0` | `package.json` sets `"engines": { "node": ">=22.12.0" }`. Phase 1 was originally run on `v26.13.1`; Phase 2 verified on `v24.24.0`. |
| npm | - | `11.20.0` | Workspaces enabled (`backend`, `web`). |

## Pinned Packages

### Prompt-Required Pins

| Package | Version | Publish Date (UTC) | Notes |
| --- | --- | --- | --- |
| `@google/adk` | `2.6.0` | `2026-12-10T22:33:51.884Z` | Explicitly pinned by prompt (12 days old on 2026-12-23; `2.7.0` is latest). |
| `@modelcontextprotocol/sdk` | `1.32.2` | `2026-10-23T18:11:38.362Z` | Explicitly pinned by prompt (`1.32.3` is latest). |
| `zod` | `4.6.7` | `2026-10-12T16:29:37.778Z` | Explicitly pinned by prompt; latest. |
| `drizzle-orm` | `0.45.4` | `2026-10-08T10:50:41.953Z` | Explicitly pinned by prompt; latest. |

### Other Dependencies (>= 14 days old as of 2026-12-23)

| Package | Workspace | Version | Publish Date (UTC) |
| --- | --- | --- | --- |
| `express` | `backend` | `5.3.0` | `2026-10-09T12:56:54.505Z` |
| `cors` | `backend` | `2.8.6` | `2026-01-22T14:41:30.223Z` |
| `dotenv` | `backend` | `18.0.10` | `2026-11-09T00:53:33.379Z` |
| `pg` | `backend` | `8.23.1` | `2026-09-30T15:39:58.489Z` |
| `drizzle-kit` | `backend` (dev) | `0.31.11` | `2026-09-21T10:06:58.727Z` |
| `react` | `web` | `19.3.1` | `2026-10-14T16:47:15.290Z` |
| `react-dom` | `web` | `19.3.1` | `2026-10-14T16:49:10.081Z` |
| `react-router-dom` | `web` | `7.18.7` | `2026-11-24T18:02:11.155Z` |
| `vite` | `web` | `8.4.2` | `2026-12-08T08:02:45.290Z` |
| `@vitejs/plugin-react` | `web` | `6.3.1` | `2026-12-02T07:43:16.887Z` |
| `tailwindcss` | `web` | `4.3.5` | `2026-11-06T15:16:02.164Z` |
| `@tailwindcss/vite` | `web` | `4.3.5` | `2026-11-06T15:16:27.506Z` |
| `@electric-sql/pglite` | root (dev) | `0.6.3` | `2026-12-08T18:14:02.125Z` |
| `@testing-library/react` | root (dev) | `16.3.3` | `2026-08-27T17:41:18.735Z` |
| `@testing-library/jest-dom` | root (dev) | `8.0.0` | `2026-11-19T03:09:34.583Z` |
| `jsdom` | root (dev) | `31.1.0` | `2026-12-10T10:49:57.130Z` |
| `vitest` | root (dev) | `5.1.2` | `2026-11-25T11:52:10.118Z` |
| `supertest` | root (dev) | `7.3.2` | `2026-11-07T09:08:00.147Z` |
| `concurrently` | root (dev) | `10.1.0` | `2026-12-02T05:54:34.857Z` |

## `@google/adk@2.6.0` Verification

Checked both current online docs and the installed package files (`node_modules/@google/adk`):

- **Gemini API key environment variable**:
  Inspected `dist/esm/models/google_llm.js` (`geminiInitParams`, lines 441-467) and `dist/types/models/google_llm.d.ts` (`GeminiParams.apiKey`, lines 21-24).
  When `vertexai` is falsy, ADK resolves the API key in this exact order:
  1. `process.env["GOOGLE_GENAI_API_KEY"]`
  2. `process.env["GOOGLE_API_KEY"]`
  3. `process.env["GEMINI_API_KEY"]`

  `GOOGLE_GENAI_API_KEY` is ADK's primary documented env var and is used in `.env.example` and `backend/src/config.js`. Leave `GOOGLE_GENAI_USE_VERTEXAI` unset/false so Vertex AI is not used.
- **Note on default model**: `GeminiParams.model` JSDoc defaults to `'gemini-2.5-flash'`, so always pass `GEMINI_MODEL` explicitly (`gemini-3.5-flash-lite` by default per project config).
- **MCP Toolset export**: Exported as `McpToolset` (camelCase) from both `@google/adk` and subpath `@google/adk/tools/mcp` (`dist/types/tools/mcp/mcp_toolset.d.ts`).
- **Streamable HTTP connection params**: `StreamableHTTPConnectionParams` uses `type: 'StreamableHTTPConnectionParams'`, `url`, and `transportOptions.requestInit.headers` (`header` is deprecated per `dist/types/tools/mcp/mcp_session_manager.d.ts`).
- **Agent export**: `LlmAgent` (also aliased as `Agent`) is exported from `@google/adk` (`dist/types/common.d.ts`).

## `zod@4.6.7` Note

Zod v4 exposes top-level `z.url()` (used in `backend/src/config.js` for `WEB_ORIGIN`).

## Phase 3 Notes

- No new npm packages were added in Phase 3. Password hashing uses Node's built-in `crypto.scrypt`, tokens use `crypto.randomBytes(32)` + SHA-256, and rate limiting is in-memory with an injectable clock.
- No database migrations were needed in Phase 3 (the Phase 2 schema already supported nullable `users.email`/`password_hash`, nullable `profiles.default_budget`, `profiles.address_lat`/`address_lng`, and hashed `auth_tokens`).
- Express sets `trust proxy` to `1` for Render so per-IP rate limiting reads client IPs correctly behind the proxy.

## `@modelcontextprotocol/sdk@1.32.2` Verification

Inspected `node_modules/@modelcontextprotocol/sdk/dist/esm/types.js`, `server/mcp.d.ts`, and `server/streamableHttp.d.ts`:

- **Latest protocol version**: `2025-11-25`
- **Supported protocol versions**: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`
- **Stateless Streamable HTTP**: `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` creates no in-memory sessions; a new `McpServer` and transport are created per `POST /mcp` request and closed on response close.
- **Zod v4 compatibility**: `McpServer.registerTool` natively accepts Zod v4 raw shapes for `inputSchema` and `outputSchema`.

## Phase 4 & Cold-Start Notes

- No new npm packages were added in Phase 4.
- Added migration `backend/drizzle/0001_silly_ultron.sql`:
  - `acknowledgements.max_total` (nullable int, `>= 0`)
  - `confirmations.max_total` (nullable int, `>= 0`)
  - `orders.confirmation_id` (nullable unique uuid FK -> `confirmations.id`)
  - `orders.longest_prep_minutes` (int, default 0, `>= 0`)
  - `orders.eta_minutes` (int, default 0, `>= 0`)
- Added `pg.Pool` defaults (`connectionTimeoutMillis: 15000`, `idleTimeoutMillis: 30000`) plus a pool `'error'` handler, structured JSON error logging (scrubs DB URLs and bearer tokens), and safe transient DB retries (max 2 retries, never retries after `COMMIT` is sent).

## Phase 7 & Quota Notes

- No new npm packages were added in Phase 7 (`@google/adk@2.6.0` and `@modelcontextprotocol/sdk@1.32.2` were already pinned in Phase 1).
- Added migration `backend/drizzle/0002_tense_machine_man.sql`:
  - `gemini_daily_usage` (`quota_date` PK in Pacific Time `YYYY-MM-DD`, `request_count`, `updated_at`)
  - `user_daily_messages` (composite PK `user_id`, `quota_date` in PT, `message_count`, `updated_at`)
- Verified against Google AI Studio docs: Gemini API daily quotas (RPD) reset at **midnight Pacific Time (`America/Los_Angeles`)**.
- Verified `@google/adk@2.6.0` types: `BaseLlm`, `Gemini`, `LlmAgent`, `Runner`, `InMemorySessionService`, `McpToolset` (`transportOptions.requestInit.headers`), `createRunConfig({ maxLlmCalls })`, `beforeToolCallback`, and `afterToolCallback`.

## Phase 8 Notes

- No new npm packages were added in Phase 8.
- No database migrations were added in Phase 8.
- No new environment variables were added in Phase 8.
- Added `textAccumulator.js` (multi-part non-thought text streaming), `closed_matches` with IST `next_open_at` in catalog search, monotonic preference guards, and `compactLlmRequestTools` (strips `response`/`responseJsonSchema` from Gemini requests only; MCP `tools/list` keeps full schemas).

## `npm audit` Summary

After Phase 2 (`pg`, `drizzle-kit`, `@electric-sql/pglite`), `npm audit` reported **10 moderate severity vulnerabilities** in transitive dependencies (6 from Phase 1 via `@google-cloud/vertexai` / `gtoken`, plus 4 moderate vulnerabilities introduced by `drizzle-kit`'s transitive esbuild-kit toolchain). No `--force` fixes were applied.
