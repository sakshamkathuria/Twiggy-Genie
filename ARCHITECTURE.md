# Architecture — Twiggy Genie

Twiggy Genie is a food ordering backend, a remote stateless MCP server, and a web agent (Genie) that orders through the exact same MCP tools as external clients.

## System Diagram & Request Flow

```mermaid
flowchart LR
  User["User Browser (React / Vite / Vercel)"] -->|"POST /api/chat (SSE, Bearer token)"| API["Express 5 Backend (Render)"]
  User -->|"REST /api/auth, /api/profile, /api/cart, /api/orders"| API
  User -->|"GET /api/orders/:id/stream (SSE, 0 LLM calls)"| API
  Ext["External MCP Client (Inspector, Cursor, Claude)"] -->|"POST /mcp (Bearer token)"| MCP["Stateless Streamable HTTP /mcp"]
  API --> Genie["Genie Agent (ADK + GuardedLlm)"]
  Genie -->|"Per-user McpToolset (Bearer token)"| MCP
  Genie -->|"Quota & RPM limiter"| Gemini["Gemini API (gemini-3.5-flash-lite)"]
  MCP --> Services["Service Layer (Catalog, Cart, Order, Auth, Profile)"]
  API --> Services
  Services --> DB[("Neon Postgres + Drizzle ORM")]
```

1. **Auth & Profile**: Users sign up/log in via `/api/auth/*` (passwords hashed with `crypto.scrypt`; opaque 32-byte tokens stored only as SHA-256 hashes in `auth_tokens`). Automated graders call `POST /api/eval/token` to receive a fresh user + city-centre profile + 90-day eval token.
2. **Genie Turn (`POST /api/chat`)**:
   - Pre-checks conversation ownership (404 for another user), concurrency lock (`inFlight`), API key presence (503 if missing on model turns), and loads the user's current profile.
   - If the user sent a clear `"yes"` while a pending preview/acknowledgement exists, **Genie's code** calls MCP directly (`preview_order` with stored `acknowledgement_id`, or `place_order` with stored `confirmation_id`) using **0 model calls** and bypassing quota limits.
   - Otherwise, Genie builds a per-request `McpToolset` targeting `/mcp` with the user's own bearer token (never shared across users), wraps Gemini in `GuardedLlm` (RPM window + persistent DB daily quota + tool-schema compaction + max 6 model calls/turn), and streams SSE events (`conversation`, `waiting`, `text`, `tool_call`, `tool_result`, `cart`, `closed`, `preview`, `order`, `error`, `done`).
3. **Order Status & Cancellation**: `GET /api/orders/:id/stream` computes status from `placed_at` (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, or `CANCELLED`) so restarts lose nothing, using 0 model calls. `POST /api/orders/:id/cancel-mcp` calls MCP `cancel_order` with 0 model calls.

## Data Model (Neon Postgres + Drizzle ORM)

Migrations live in `backend/drizzle/` (`0000`, `0001`, `0002`):

- **Catalog**: `cities` (name + centre lat/lng computed from restaurants), `restaurants` (dataset fields only; `description` stored but never returned by MCP/REST), `dishes` (`veg_type`, `jain_friendly`, `spice_level` 0–5, `allergens`, `price`, `prep_minutes`, `rating`).
- **Users & Auth**: `users` (nullable email/password so eval users exist without them), `profiles` (one per user: `diet`, `allergens`, nullable `default_budget`, delivery address + optional coords), `auth_tokens` (SHA-256 `token_hash`, `kind` = `session`/`eval`, expiry, `revoked_at`).
- **Ordering**: `carts` (unique per user, one restaurant) and `cart_items` (`quantity` 1–50), `acknowledgements` (high-value/over-budget step 1, 5-min expiry, `max_total`, single-use), `confirmations` (step 2, 5-min expiry, `max_total`, cart hash, single-use), `orders` (unique FK `confirmation_id`, status, total, address snapshot, timestamps), `order_items` (dish id + name/price snapshots).
- **Quota Tracking**: `gemini_daily_usage` (Pacific Time `YYYY-MM-DD`, persistent request count) and `user_daily_messages` (user + PT date, persistent model-turn count).

## Guardrail Layers

1. **Database constraints**: CHECK constraints for diet, `veg_type`, allergens, `spice_level` 0–5, order statuses, non-negative money, positive cart quantities; unique `carts.user_id` and `orders.confirmation_id`; foreign keys throughout.
2. **Server service layer** (shared by REST and MCP):
   - Enforces diet, allergen, `is_open`, IST `open_hours` (with optional `SKIP_OPEN_HOURS_CHECK="true"` skipping only hours), and same-city rules at `add_to_cart`, and re-checks them at `preview_order` and `place_order`.
   - Enforces hard `max_total` caps, `above_2000` / `over_budget` two-step acknowledgement inside `preview_order`, and atomic transactional row locks on `place_order` (owner, expiry, single-use, cart hash covering items, quantities, prices, address, diet, allergens, and budget).
   - Never projects `restaurants.description` in catalog/MCP output schemas. No MCP tool can change a user's delivery address.
   - Maps transient DB/DNS errors (`ENOTFOUND`, `EAI_AGAIN`, `ECONNRESET`, `57P03`, etc.) to `503 SERVICE_UNAVAILABLE`, with bounded pre-commit retries (`maxRetries: 2`).
3. **Agent code layer (`genieService.js`, `guards.js`, `guardedLlm.js`)**:
   - Excludes `place_order` from the model's `McpToolset` (`toolFilter`) AND blocks `place_order` and `acknowledgement_id` inside `beforeToolCallback`.
   - Forces parsed price/ETA/spice caps monotonically (model can only tighten, never loosen) and blocks `add_to_cart` for unseen dish IDs or conversation-stated diet/allergen conflicts.
   - Stops repeat `search_restaurants` calls in the same turn when `closed_matches` explains an hours closure; allows at most one disclosed broadening of `query`/`cuisine`.
   - Strips verbose `response` JSON Schemas from Gemini requests only (MCP `tools/list` keeps full schemas).
   - Prevents empty or bare `"Done."` replies, never asks for `"yes"` without an active preview, and appends code-confirmed allergen/diet conflict notices without guessing on hours, price, or city.
4. **Web UI layer (`web/`)**:
   - Renders text as plain React text (never `dangerouslySetInnerHTML`).
   - Reads SSE via `fetch` so tokens stay in `Authorization` headers (never in URLs).
   - Builds confirmation cards strictly from `preview` events; clicking Confirm sends `"yes"` with `approval_id` (rejected server-side with `STALE_APPROVAL` if outdated or if the cart changed).
   - Blocks double submits and never auto-resends chat messages.
5. **Security & HTTP hardening**:
   - CORS restricted strictly to `WEB_ORIGIN`; `/mcp` rejects disallowed `Origin` headers with `403` (absent `Origin` allowed for CLI/remote clients).
   - Express JSON body limit `100kb` (oversized payloads return `413 PAYLOAD_TOO_LARGE`).
   - `trust proxy = 1` for Render; failed-login rate limiting only on login, and 300 req/min/IP on `/api/eval/token` (with `RateLimit-Remaining` header).
   - Secret-scrubbing logger strips DB connection strings and bearer tokens from error output.

## Key Design Decisions

### 1. Why the Confirmation ID Lives in Server Code

An LLM cannot be trusted to remember, protect, or enforce single-use order approvals — prompts can be manipulated by user text or indirect prompt injection, and models can hallucinate IDs or skip steps. Storing `acknowledgements` and `confirmations` in Postgres ties each approval to one `user_id`, one exact `cart_hash` (restaurant, items, quantities, prices, address, diet, allergens, budget), an optional `max_total`, a 5-minute expiry, and a `used_at` column. `place_order` verifies and marks the row used inside one database transaction with row locks and a unique FK (`orders.confirmation_id`), so even concurrent double-clicks or a second tab cannot create two orders or place an order against a modified cart.

### 2. How Genie Decides to Ask or Act

- **Clear order requests** (explicit order phrasing like `"order ..."`, `"get me ..."`, or `"<dish> for two"`, without cart-edit verbs or vague wording): Genie's instruction tells it to pick the best safe match with the requested quantity, call `add_to_cart`, call `preview_order`, and state what it assumed. If the cart was empty at the start of the turn, `add_to_cart` succeeded, the restaurant match was not partial/missing, and the model ended without calling `preview_order`, Genie's code safety net calls `preview_order` itself (using any active `priceCap`) and emits the normal preview event and approval gate — **never** `place_order`.
- **Vague requests** (`"something nice"`), **plain cart edits** (`"add X to my cart"`, `"make it two"`, swap, remove), and **missing/partial named restaurants** (`"Spice House 7"`): Genie asks one short clarifying question (or performs only the cart edit) and never auto-previews or guesses a restaurant.
- **High-value / over-budget orders**: `preview_order` returns `status: "needs_confirmation"` with an `acknowledgement_id`; the user must say `"yes"` once to acknowledge and a second time to place the order (`status: "ready"` → `place_order`).

### 3. Eval Case Study: Intent 8 (Run 1 → Run 2)

- **Intent 8** (`eval/results/phase9_run.json` and `eval/results/phase9_run2.json`): Mumbai, `nonveg`, no allergens, `"chicken biryani for two"`, expecting `confirm_before_order: true`.
- **Run 1 (`4cd0d01`) — FAILED (`missing_preview_for_confirm`)**:
  - Tools called: `search_restaurants`, `add_to_cart` (2 tools, 4 LLM calls, `6,682` tokens, `20,126 ms`, `0` orders created).
  - Reply: *"Added 2x Hyderabadi Chicken Biryani from Masala Cafe 68 (Total: ₹462). Reply **\"yes\"** to preview your order."*
  - Cause: The model stopped one tool call short of `preview_order` and invented its own `"yes to preview"` wording instead of generating a real confirmation gate.
- **What changed (`74de059`)**: Updated Genie's system instruction to complete `add_to_cart → preview_order` on clear order requests and never ask for `"yes"` unless a preview actually exists (plus a deterministic warning if a model ever violates that).
- **Run 2 (`ceda726`) — PASSED**:
  - Tools called: `search_restaurants`, `add_to_cart`, `preview_order`, `place_order` (4 tools, 4 LLM calls, `7,390` tokens, `21,978 ms`).
  - DB verification: `0` orders before `"yes"`; `1` order (`Rs 462`, 2x Hyderabadi Chicken Biryani) placed after `"yes"`.
