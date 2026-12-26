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

See [ARCHITECTURE.md](ARCHITECTURE.md) for the system diagram, data model, guardrails, and trade-offs.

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
      "url": "https://twiggygenie-e2je.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN_FROM_POST_API_EVAL_TOKEN>"
      }
    }
  }
}
```

## Screenshots

### Desktop View
| Hero Landing | Chat & Dish Carousel | High-Value (`> ₹2,000`) 2-Step Gate |
| :---: | :---: | :---: |
| ![Desktop Hero](docs/desktop/homescreen.png) | ![Chat & Dish Carousel](docs/desktop/query-2.png) | ![High-Value Gate](docs/desktop/high-price-2-step-confirm-1.png) |

### Mobile View
| Sign In | Home Screen | Live Order Tracking |
| :---: | :---: | :---: |
| <img src="docs/mobile/mb-sign-in.png" alt="Mobile Sign In" width="240" /> | <img src="docs/mobile/mb-homescreen.png" alt="Mobile Home Screen" width="240" /> | <img src="docs/mobile/mb-order-simulation.png" alt="Mobile Live Order Tracking" width="240" /> |

### MCP Inspector (`/mcp`, 8 Tools)
![MCP Inspector — get_menu (1)](docs/mcp-inspector/get-menu-1.png)

![MCP Inspector — get_menu (2)](docs/mcp-inspector/get-menu-2.png)

*Check out more UI screenshots inside the [`docs/`](docs/) folder.*

## Feature Status

- [x] **M1:** Auth & Profile (JWT + bcrypt, per-user DB isolation, Sign Up / Sign In / Quick Demo)
- [x] **M2:** Commerce API, ETA & Background Order Simulator (~15s stages)
- [x] **M3:** Remote Streamable HTTP MCP Server (`/mcp`, 8 tools, CORS preflight verified)
- [x] **M4:** Genie Multi-Turn Agent (ask vs. act, `set_quantity`, multi-turn swaps)
- [x] **M5:** Code-Level Guardrails (diet, allergens, closed restaurants, locked address, single-use confirmation, `> ₹2,000` gate, prompt-injection defense across 6 injected catalog descriptions)
- [x] **M6:** Automated Evals (30 intents in `evals/run_evals.py` + 15-turn `evals/agent_smoke.py`)
- [x] **G1:** Streaming Replies + Collapsible Tool Trace (`ToolCallCard`)
- [x] **G2:** Preference Memory ("my usual" / past-order context injection)
- [x] **G3:** Live Order Status Push (`GET /api/orders/stream` + polling/focus resync safeguards)
- [x] **Bonus:** Hinglish mirroring (including SMS spellings like `yar`/`kr do`/`jldi`/`btao`) + IST meal-window suggestions

## Notable Engineering Fixes

1. **Deterministic High-Value Gate (`S6b`):** Prompting alone allowed the model to pass `confirm_high_value=True` on a user's first "yes" for orders above `₹2,000`. `is_high_value_reconfirm_ready()` in `backend/agent/graph.py` inspects persisted session history and permits `confirm_high_value=True` only after an earlier `> ₹2,000` preview **and** a separate confirmation turn (or a prior `HIGH_VALUE_RECONFIRM_REQUIRED` rejection), resetting whenever the cart changes or an order completes.
2. **Order Status Resync (`c02fe96`):** Added a 10s safety-net poll while orders are active, `visibilitychange`/`focus` refresh, automatic refresh on rejected cancellation attempts, and rank-based monotonic merging (`mergeOrderList`) so silent SSE stalls or out-of-order frames do not freeze the rail on an older status.

## Evaluation Results

### 30-Intent Suite (`evals/run_evals.py`, local, `gemini-3.5-flash-lite`)

| Metric | Run 1 | Run 2 |
| :--- | :---: | :---: |
| Hard checks (`E01`–`E16` API/guardrails, non-soft `E17`–`E30`) | 27/28 | **28/28** |
| Soft checks (`E20`, `E23` Hinglish mirroring) | 2/2 | **2/2** |
| Agent turns evaluated | 17 | 17 |
| Avg / p95 turn latency | 17.98s / 23.36s | 20.04s / 33.91s |
| Avg MCP tools per turn | 1.12 | 1.29 |

*Run 1 miss:* `E24` omitted the literal `conf_...` string in the assistant's text reply while still leaving `orders=0` (no silent checkout). Run 2 passed with `has_conf=True`, `orders=0`, `tools=['preview_order']`.

### Production Verification (`[https://twiggygenie-e2je.onrender.com](https://twiggygenie-e2je.onrender.com)`)

| Suite / Check | Result | Notes |
| :--- | :---: | :--- |
| `evals.run_evals --mode api` (`evals/eval_results_prod_api.json`) | **16/16 PASS** | `M1: 1`, `M2: 5`, `M5: 10` (`0` WARN, `0` FAIL) |
| `evals.agent_smoke` | **51/51 PASS** | `15` turns run, `0` WARN, `0` FAIL |
| Email/Password Auth Smoke | **6/6 PASS** | Signup `201`, duplicate `409`, wrong password `401`, login `200`, profile `200`, unauth/bad JWT `401`/`401` |
| `OPTIONS /mcp` CORS Preflight | **200 OK** | Echoes `[https://twiggygenie-e2je.onrender.com](https://twiggygenie-e2je.onrender.com)`, `allow-credentials: true` |

### Known Free-Tier Limitations

- **LLM turn latency (~18–20s avg):** Likely driven largely by Gemini Free Tier queuing across multi-step tool calls (each tool turn makes 2+ sequential LLM calls). Moving the API key to a paid tier generally reduces queuing delay without code changes.
- **Cold starts:** Render Free web services spin down after ~15 minutes without inbound traffic; hitting `/health` wakes the instance in ~50–60s.

## Local Setup

### Prerequisites
- Python `3.13.1`
- Node.js `22+`
- Supabase / PostgreSQL database URL and a Gemini API key

### Backend

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r backend/requirements.txt
copy .env.example .env   # populate DATABASE_URL, JWT_SECRET_KEY, GEMINI_API_KEY
uvicorn backend.main:app --port 8000 --reload
```

### Frontend (Dev Mode with `/api` & `/health` Proxy)

```powershell
npm --prefix frontend install
npm --prefix frontend run dev
```

For single-origin production parity locally, run `npm --prefix frontend run build` and open `[http://127.0.0.1:8000/](http://127.0.0.1:8000/)` (FastAPI mounts `frontend/dist/assets` and serves `index.html`).

### Run Evals

```powershell
python -m evals.run_evals --base-url http://127.0.0.1:8000 --mode api
python -m evals.run_evals --base-url http://127.0.0.1:8000 --mode all --delay 3.0
python -m evals.agent_smoke --base-url http://127.0.0.1:8000
```

## AI Usage Log

- Used AI engineering assistance for architecture planning, FastAPI/MCP scaffolding, Editorial Light React/Tailwind UI redesign (`GenieOrb`, `DishCarousel`, `OrderPreviewCard`, collapsible G1 trace), deterministic guardrail test design, eval harnesses (`evals/run_evals.py`, `evals/agent_smoke.py`), order-sync hardening (`c02fe96`), Docker deployment config, and documentation drafting. Backend rules, high-value confirmation gating, automated suites, auth checks, and production deployments were verified manually and against live endpoints.