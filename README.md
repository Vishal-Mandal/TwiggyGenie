# Twiggy Genie — AI Food Ordering over MCP

Submission for **India AI Open · Round 2 · AI Engineer (Build)**.

Twiggy Genie exposes Twiggy's catalogue, cart, and order lifecycle through a Commerce API, a remote **Streamable HTTP MCP server** (`/mcp`), and **Genie**, a streaming web chat agent powered by the same MCP tools.

## Architecture (Planned)
- **Commerce API (`backend/commerce/`):** FastAPI + Supabase PostgreSQL (`R001`–`R120`, `D0001`–`D3000`).
- **Guardrails (`backend/commerce/guardrails.py`):** Deterministic Python checks for allergens, diet rules, closed restaurants, `> ₹2,000` high-value re-confirmation, confirmation ID binding, and prompt-injection sanitization.
- **MCP Server (`backend/mcp_server/`):** Remote Streamable HTTP at `/mcp` with per-user Bearer auth.
- **Genie Agent (`backend/agent/`):** LangGraph agent powered by Gemini calling the exact MCP tools.
- **Web App (`frontend/`):** React (Vite) + Tailwind CSS served single-origin from FastAPI.

## Required Contract
- **Test Token Endpoint:** `POST /api/eval/token`
- **MCP Endpoint:** `/mcp` (Streamable HTTP, `Authorization: Bearer <token>`)
- **MCP Tools:** `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`

## Feature Status
- [ ] M1: Auth & Profile (per-user isolation)
- [ ] M2: Commerce API, ETA & Order Simulator
- [ ] M3: Remote Streamable HTTP MCP Server
- [ ] M4: Genie Multi-Turn Agent
- [ ] M5: Code-Level Guardrails
- [ ] M6: Automated Evals (≥ 25 intents)
- [ ] G1: Streaming Replies + Tool Trace
- [ ] G2: Preference Memory
- [ ] G3: Live Order Status Push (SSE)
- [ ] Bonus: Hinglish + Time-of-Day Suggestions

## Local Setup
*(To be completed in Phase 4)*

## Eval Results
*(To be populated in Phase 4)*

## AI Usage Log
*(Updated throughout build phases)*