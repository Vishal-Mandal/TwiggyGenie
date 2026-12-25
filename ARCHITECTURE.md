# Twiggy Genie — Architecture

## 1. System Diagram

```mermaid
flowchart LR
    subgraph Clients
        UI["React + Vite Web App\n(Editorial Light UI · SSE)"]
        EXT["External MCP Clients\n(MCP Inspector / Evaluators)"]
    end

    subgraph Render["Render Web Service (Docker · Single Origin · Singapore Free Tier)"]
        CORS["CORSMiddleware\n(outermost · LIFO)"]
        AUTH["MCPAuthMiddleware\n(pure ASGI · Bearer JWT · ContextVar)"]
        SPA["Static SPA Serving\nfrontend/dist"]
        API["FastAPI Routes\n/api/auth · /api/eval/token · /api/profile\n/api/cart · /api/orders · /api/chat · /health"]
        MCP["FastMCP Server (/mcp)\nStreamable HTTP · 8 Tools"]
        AGENT["Genie Agent (LangGraph)\nMCP Client Loopback + History Gate"]
        SIM["Background Order Simulator\n(~15s/stage)"]
    end

    DB[("Supabase PostgreSQL\nSQLAlchemy + psycopg")]
    LLM["Gemini API\n(gemini-3.5-flash-lite)"]

    UI -->|"HTTPS REST + SSE"| CORS
    EXT -->|"HTTPS POST/OPTIONS /mcp\nAuthorization: Bearer JWT"| CORS
    CORS --> SPA
    CORS --> API
    CORS --> AUTH --> MCP

    API --> AGENT
    AGENT -->|"[http://127.0.0.1](http://127.0.0.1):$PORT/mcp\n(langchain-mcp-adapters)"| AUTH
    AGENT -->|"Streaming LLM calls"| LLM

    API --> DB
    MCP --> DB
    SIM --> DB
```

### Request Flow Highlights
- **Single-origin deployment:** Multi-stage Docker image (`node:22-slim` builds `frontend/dist`; `python:3.13.1-slim` runs one Uvicorn worker with `--proxy-headers`). FastAPI serves `/assets` and SPA fallback while reserving `/api`, `/mcp`, `/health`, `/docs`, `/redoc`, and `/openapi.json` so missing API paths return `404` instead of HTML.
- **Middleware ordering:** Starlette executes middleware LIFO. Registering `MCPAuthMiddleware` before `CORSMiddleware` lets CORS headers attach on `OPTIONS` preflights and `401` rejections from `/mcp`.
- **Internal MCP loopback:** In production, `resolve_mcp_url()` reads Render's injected `PORT` so Genie calls the same `/mcp` tool layer (`http://127.0.0.1:$PORT/mcp`) that external clients use, rather than bypassing MCP with direct Python calls.
- **Lifespan management:** FastAPI's lifespan creates missing tables idempotently (`Base.metadata.create_all`), launches the background order simulator (`run_simulator_loop`), and hosts `mcp.session_manager.run()`.

---

## 2. Data Model (Logical Schema)

Backed by Supabase PostgreSQL via SQLAlchemy (`backend/db/models.py`). Physical table names and constraint definitions live there; the logical entities and key attributes exposed through the API/MCP contracts are:

| Entity | Purpose | Key Attributes |
| :--- | :--- | :--- |
| **User** | Account, dietary guardrails, and locked delivery address | `id`, `email` (unique), `password_hash` (bcrypt), `name`, `city`, `address`, `lat`, `lng`, `diet` (`veg` / `jain` / `eggetarian` / `nonveg`), `allergens` (list), `default_budget`, `is_eval_user` |
| **Restaurant** | Seeded catalog (`R001`–`R120` across 6 Indian cities) | `id`, `name`, `cuisine`, `city`, `rating`, `is_open`, `open_hours`, `price_band`, description (treated as untrusted input) |
| **Dish** | Seeded menu items (`D0001`–`D3000`) | `id`, `restaurant_id` (FK → Restaurant), `name`, `price`, `veg_type`, `jain_friendly`, `spice_level` (0–5), `allergens` (list), `prep_minutes`, `rating` |
| **Cart / Cart Item** | Per-user active basket (single-restaurant invariant) | `user_id` (FK → User), `restaurant_id` (FK → Restaurant), `dish_id` (FK → Dish), `quantity` |
| **Order Preview / Confirmation** | Single-use checkout token bound to cart state | `confirmation_id` (`conf_...`), `user_id`, cart snapshot/signature, `total_amount`, `delivery_address`, `requires_high_value_confirmation`, `expires_at`, used flag |
| **Order** | Persisted order lifecycle and audit trail | `order_id` (`ORD-...`), `user_id` (FK → User), `restaurant_id`, `items` snapshot, `total_amount`, `delivery_address` (locked from profile), `status` (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED` / `CANCELLED`), `status_history` timestamps, `eta_minutes`, `created_at` |
| **Chat Message** | Persisted multi-turn session history and tool traces | `id`, `user_id` (FK → User), `session_id`, `role` (`user` / `assistant`), `content`, `tool_calls` (JSON trace), `created_at` |

### Key Invariants
- **Per-user isolation:** Every REST route and MCP tool resolves the authenticated `user_id` from the Bearer JWT (`_current_user_id` `ContextVar` inside `/mcp`) and scopes DB reads/writes to that user.
- **Locked delivery address:** Orders copy `delivery_address` strictly from the user's saved profile on the server; chat text and restaurant descriptions cannot override it.
- **Cart-bound single-use confirmations:** `preview_order` creates a `confirmation_id` (`CONFIRMATION_TTL_MINUTES`, default `10m`). Editing the cart invalidates it (`CONFIRMATION_CART_MISMATCH`), and reusing it fails (`CONFIRMATION_ALREADY_USED`).
- **Two-step high-value gate:** Carts above `HIGH_VALUE_THRESHOLD` (`₹2,000`) require `confirm_high_value=True`, and Genie's `is_high_value_reconfirm_ready()` allows that flag only after a separate prior preview turn and a subsequent user confirmation turn (or a prior `HIGH_VALUE_RECONFIRM_REQUIRED` rejection).

---

## 3. Defense-in-Depth Guardrails

| Layer | Responsibility |
| :--- | :--- |
| **Server Python (`guardrails.py`, `service.py`)** | Blocks diet/allergen violations, closed restaurants, cross-restaurant cart mixing, invalid/reused `confirmation_id`, late cancellations (`OUT_FOR_DELIVERY`+), address hijacking, and unconfirmed `> ₹2,000` orders across both REST and MCP. |
| **MCP Layer (`server.py`)** | Exposes the exact 8 typed tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`) with Pydantic validation; rewrites bare `/mcp` to `/mcp/` internally to skip 307 redirects on `POST`; maps `GuardrailViolation` and `CommerceError` to structured JSON `ToolError` payloads. |
| **Agent Orchestration (`graph.py`, `prompts.py`)** | Enforces deterministic 2-turn gating for `> ₹2,000` (`is_high_value_reconfirm_ready()`), caps fallback menu checks, mirrors Hinglish, and treats catalog descriptions as untrusted data. |
| **Frontend UI (`DishCarousel.tsx`, `CartPanel.tsx`, `OrdersPanel.tsx`)** | Surfaces unsafe-item warnings, `DIFFERENT_RESTAURANT` replace-cart prompt, 2-step UI preview (`1/2` → `2/2`), and collapsible tool-call error badges (`ToolCallCard`). |

---

## 4. Key Trade-Offs & Decisions

| Decision | Chosen Option | Alternative Considered | Rationale & Trade-Off |
| :--- | :--- | :--- | :--- |
| **Deployment topology** | Single-origin Docker container (FastAPI serves built Vite SPA + API + `/mcp`) | Separate static frontend host + backend service | Cuts cross-origin cookie/CORS friction and simplifies Render deployment; trade-off is coupling frontend rebuilds to container deploys (~1.5 min). |
| **MCP transport & state** | `stateless_http=True`, `json_response=True`, pure ASGI JWT middleware + `ContextVar` + short-lived DB sessions per tool call | Stateful sticky sessions / `BaseHTTPMiddleware` | Avoids buffering glitches with streaming responses, reduces DB session leakage risk across async turns, and scales cleanly under concurrent eval callers. `enable_dns_rebinding_protection=False` is set because the server sits behind public cloud hosts with mandatory Bearer JWT auth. |
| **Hosting & LLM tier** | Render Singapore Free tier (`0.1 CPU`, `512 MB RAM`) + Gemini `gemini-3.5-flash-lite` Free tier | Paid always-on compute + Paid Gemini API tier | Keeps hosting cost at zero for competition evaluation; trade-off is ~50–60s cold starts after ~15 min idle and ~18–20s avg multi-tool turn latency driven largely by Gemini Free Tier queuing. |
| **Order simulator** | In-process `asyncio` task advancing orders every ~15s (`1` Uvicorn worker) | Redis/Celery worker queue | Keeps the stack minimal and demoable inside one free container; trade-off is requiring a single worker (multiple workers would duplicate ticks). |
| **Live order updates** | SSE (`/api/orders/stream`) + 5s disconnect fallback + 10s safety-net poll + tab-focus refresh + monotonic status merging | WebSockets or SSE alone | Avoids WebSocket infra overhead and guards against silent proxy buffering or stale status frames (`c02fe96`); adds slight `GET /api/orders` traffic only while orders are active. |
| **High-value `> ₹2,000` gate** | Deterministic session-history check (`is_high_value_reconfirm_ready()`) + server error | System prompt instruction alone | Prompting alone could pass `confirm_high_value=True` on the first "yes." Code-level gating keeps the 2-turn check reliable across phrasings (English and Hinglish). |
| **Dish card visuals** | Editorial zero-photo cards hydrated from MCP `tool_end` payloads | External stock photos / image URLs | Dataset has no `image_url` or `original_price`. Zero-photo cards avoid mismatched dishes, broken links, copyright issues, and fake strikethrough pricing while displaying real FSSAI marks, ETA, spice level, and allergen chips. |
| **Known minor quirk** | FastAPI `@app.get` routes return `405` on `HEAD /` | Custom `@app.api_route` for `GET` + `HEAD` | Harmless for browsers and Render's `GET /health` probe; left untouched to keep production code frozen before submission. |