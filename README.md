# Twiggy Genie — AI Food Ordering over MCP

Submission for **India AI Open · Round 2 · AI Engineer (Build)**.

Twiggy Genie exposes Twiggy's catalogue, cart, and order lifecycle through a FastAPI Commerce API, a remote **Streamable HTTP MCP server** (`/mcp`), and **Genie**, a streaming web chat agent powered by those exact 8 MCP tools.

- **Live App:** https://twiggygenie-e2je.onrender.com *(Render Free tier — first request after ~15 min idle typically takes ~50–60s to wake)*
- **MCP Endpoint:** `https://twiggygenie-e2je.onrender.com/mcp` (Streamable HTTP, `Authorization: Bearer <token>`)
- **Health Check:** https://twiggygenie-e2je.onrender.com/health
- **Eval Token Endpoint:** `POST https://twiggygenie-e2je.onrender.com/api/eval/token`

## Architecture

Single-service Docker deployment (`node:22-slim` → `python:3.13.1-slim`, single Uvicorn worker with `--proxy-headers`) hosted on Render (Singapore region, Free tier), serving the compiled React/Vite bundle alongside the API, MCP server, and background order simulator from one HTTPS origin:

- **Commerce API (`backend/commerce/`):** FastAPI `0.168.4` + SQLAlchemy `2.1.10` + Supabase PostgreSQL (`psycopg 3.3.10`), serving 120 restaurants (`R001`–`R120` across Bengaluru, Mumbai, Delhi, Hyderabad, Pune, and Chennai) and 3,000 dishes (`D0001`–`D3000`).
- **Deterministic Guardrails (`backend/commerce/guardrails.py`, `service.py`):** Server-side Python checks enforced across both REST and MCP: allergen firewall (`gluten`, `tree_nut`, `peanut`, `soy`, `dairy`, `egg`, `shellfish`), strict diet enforcement (`veg`, `jain`, `eggetarian`, `nonveg`), closed-restaurant rejection, cross-restaurant cart guard, server-locked delivery address, single-use cart-bound `confirmation_id` (`CONFIRMATION_CART_MISMATCH`, `CONFIRMATION_ALREADY_USED`), and `> ₹2,000` high-value re-confirmation (`HIGH_VALUE_RECONFIRM_REQUIRED`).
- **Remote MCP Server (`backend/mcp_server/`):** `mcp==1.30.0` Streamable HTTP endpoint at `/mcp` with per-user Bearer JWT middleware (`MCPAuthMiddleware`, pure ASGI for clean streaming and `ContextVar` isolation) wrapped inside `CORSMiddleware` (LIFO ordering attaches CORS headers on `OPTIONS` preflights and `401` rejections).
- **Genie Agent (`backend/agent/`):** LangGraph `1.3.5` + `gemini-3.5-flash-lite` (`langchain-google-genai 4.6.0`) connecting to `/mcp` via `langchain-mcp-adapters 0.3.2` (internal loopback `http://127.0.0.1:$PORT/mcp` in cloud deployments). Streams tokens, tool traces, cart sync, and order events over SSE.
- **Web App (`frontend/`):** React `19.3` + TypeScript `7.1` + Vite `8.4` + Tailwind CSS `v4.3` in an **Editorial Light (Red / Black / White)** theme:
  - Pure-CSS ember-red glass **`GenieOrb`** (hero centerpiece on fresh chat + mini avatar in thread) and staggered quick-suggestion chips.
  - **`DishCarousel`** hydrating editorial zero-photo dish & restaurant cards directly from MCP `tool_end` payloads (FSSAI veg/egg/non-veg marks, Jain tags, `₹` prices, ETA, 5-bar spice meter, allergen pills, `Order Now` / `Add to Cart`) plus inline **`OrderPreviewCard`**.
  - Collapsible **G1 Tool Trace** pill (`N tools · Trace`) tucked beside `View All Options`, expanding full **`ToolCallCard`** arguments/results on click (auto-opens on guardrail blocks).
  - Collapsible desktop right rail (and mobile slide-over sheet) housing **Cart** (budget bar, 2-step `> ₹2,000` confirmation) and live **G3 Orders** (`PLACED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`, ~15s/step) with SSE streaming, 5s disconnect fallback polling, 10s safety-net resync, tab-focus refresh, and monotonic status merging.

## Required Contract

- **Test Token Endpoint:** `POST /api/eval/token`
- **MCP Endpoint:** `/mcp` (Streamable HTTP, `Authorization: Bearer <token>`)
- **MCP Tools (8):** `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`

## Test Logins & Environment Setup

- **Passwordless Instant Profile (Recommended for Evaluators):** Open the live app and use the **Quick Demo** tab (or call `POST /api/eval/token` with `{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}`) to spin up an isolated profile with pre-configured diet, allergens, city, and budget.
- **Email / Password Test Account:**
  - **Email:** `test@example.com`
  - **Password:** `11111111`
  - *(Verified via `POST /api/auth/login` and `GET /api/profile`; you can also register any fresh account via the **Sign Up** tab.)*
- **Environment Template:** Copy `.env.example` to `.env` for local runs (`DATABASE_URL`, `JWT_SECRET_KEY`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `APP_ENV`, `CORS_ORIGINS`, `ORDER_STEP_SECONDS`, `HIGH_VALUE_THRESHOLD`, `CONFIRMATION_TTL_MINUTES`). Leave `MCP_SERVER_URL` and `MCP_BASE_URL` unset in cloud deploys so `resolve_mcp_url()` targets `http://127.0.0.1:$PORT/mcp`.

### Connecting an External MCP Client

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "[https://twiggygenie-e2je.onrender.com/mcp](https://twiggygenie-e2je.onrender.com/mcp)",
      "headers": {
        "Authorization": "Bearer <TOKEN_FROM_POST_API_EVAL_TOKEN>"
      }
    }
  }
}