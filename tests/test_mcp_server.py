from __future__ import annotations

from datetime import datetime, timedelta, timezone
import importlib
import json
import os
from pathlib import Path
import sys
import tempfile
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

# If this file runs standalone, configure isolated SQLite BEFORE importing backend modules.
# If pytest already imported test_commerce_and_guardrails.py first, don't clobber its env.
_OWNS_INITIAL_ENV = "backend.db.database" not in sys.modules
_MCP_TMP_DIR = tempfile.TemporaryDirectory(prefix="twiggy_mcp_pytest_")
_MCP_DB_PATH = Path(_MCP_TMP_DIR.name) / "twiggy_mcp_test.db"
_MCP_DB_URL = f"sqlite:///{_MCP_DB_PATH.as_posix()}"

if _OWNS_INITIAL_ENV:
    os.environ["DATABASE_URL"] = _MCP_DB_URL
    os.environ.setdefault("JWT_SECRET_KEY", "pytest-only-secret-key-0123456789abcdef0123456789abcdef")
    os.environ["ORDER_STEP_SECONDS"] = "15"
    os.environ["HIGH_VALUE_THRESHOLD"] = "2000"

    from backend.config import get_settings  # noqa: E402

    get_settings.cache_clear()

import backend.db.database as db_mod  # noqa: E402
import backend.db.seed as seed_mod  # noqa: E402
import backend.main as main_mod  # noqa: E402
from backend.auth.seed_demo import seed_demo_users  # noqa: E402
from backend.db.models import Order, OrderConfirmation  # noqa: E402
import backend.mcp_server.server as mcp_mod  # noqa: E402
from backend.mcp_server.server import EXPECTED_MCP_TOOLS  # noqa: E402

MCP_ACCEPT_HEADERS = {
    "Accept": "application/json, text/event-stream",
    "Content-Type": "application/json",
}


@pytest.fixture(scope="module")
def mcp_client():
    """Provide a TestClient backed by a dedicated SQLite DB and fresh MCP session manager."""
    prev_db_engine = db_mod.engine
    prev_seed_engine = seed_mod.engine
    prev_main_engine = main_mod.engine

    if _OWNS_INITIAL_ENV:
        mcp_engine = prev_db_engine
        active_app = main_mod.app
    else:
        # Phase 1's module fixture deletes its temp DB directory during teardown,
        # so rebind SessionLocal + module engine refs to this module's fresh SQLite file.
        mcp_engine = create_engine(
            _MCP_DB_URL,
            pool_pre_ping=True,
            connect_args={"check_same_thread": False},
        )
        db_mod.engine = mcp_engine
        seed_mod.engine = mcp_engine
        db_mod.SessionLocal.configure(bind=mcp_engine)

    try:
        if not _OWNS_INITIAL_ENV:
            # StreamableHTTPSessionManager.run() can only execute once per FastMCP instance.
            # Reload server + main to build a fresh FastMCP and session manager for this module.
            importlib.reload(mcp_mod)
            reloaded_main = importlib.reload(main_mod)
            reloaded_main.engine = mcp_engine
            active_app = reloaded_main.app

        db_mod.Base.metadata.create_all(bind=mcp_engine)
        seed_mod.seed_catalog()
        seed_demo_users()

        with TestClient(active_app) as test_client:
            yield test_client
    finally:
        mcp_engine.dispose()
        if not _OWNS_INITIAL_ENV:
            db_mod.SessionLocal.configure(bind=prev_db_engine)
            db_mod.engine = prev_db_engine
            seed_mod.engine = prev_seed_engine
            main_mod.engine = prev_main_engine
        try:
            _MCP_TMP_DIR.cleanup()
        except OSError:
            pass

def _parse_rpc_response(resp) -> dict[str, Any]:
    ctype = resp.headers.get("content-type", "")
    if "text/event-stream" in ctype:
        for line in resp.text.splitlines():
            if line.startswith("data:"):
                return json.loads(line[5:].strip())
        raise AssertionError(f"No data line found in SSE MCP response: {resp.text}")
    return resp.json()


def _make_mcp_headers(
    client: TestClient,
    *,
    diet: str = "veg",
    allergens: list[str] | None = None,
    city: str = "Bengaluru",
    budget: int = 500,
) -> tuple[dict[str, str], dict[str, Any]]:
    resp = client.post(
        "/api/eval/token",
        json={
            "diet": diet,
            "allergens": allergens or [],
            "city": city,
            "budget": budget,
        },
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    headers = {**MCP_ACCEPT_HEADERS, "Authorization": f"Bearer {data['token']}"}
    return headers, data["user"]


def _call_mcp_tool(
    client: TestClient,
    headers: dict[str, str],
    name: str,
    arguments: dict[str, Any] | None = None,
    req_id: int = 1,
) -> tuple[bool, dict[str, Any] | str]:
    resp = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments or {}},
        },
        headers=headers,
        follow_redirects=False,
    )
    assert resp.status_code == 200, f"Unexpected HTTP {resp.status_code}: {resp.text}"
    result = _parse_rpc_response(resp)["result"]
    is_error = bool(result.get("isError"))
    raw_text = result["content"][0]["text"]
    try:
        payload: dict[str, Any] | str = json.loads(raw_text)
    except json.JSONDecodeError:
        payload = raw_text
    return is_error, payload


def _error_code(payload: dict[str, Any] | str) -> str:
    if isinstance(payload, dict):
        return str(payload.get("error", ""))
    return payload


# ---------- Auth & Discovery ----------


def test_mcp_auth_and_no_redirect(mcp_client: TestClient):
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}

    r_missing = mcp_client.post("/mcp", json=body, headers=MCP_ACCEPT_HEADERS, follow_redirects=False)
    assert r_missing.status_code == 401

    r_empty = mcp_client.post(
        "/mcp",
        json=body,
        headers={**MCP_ACCEPT_HEADERS, "Authorization": "Bearer   "},
        follow_redirects=False,
    )
    assert r_empty.status_code == 401

    r_tampered = mcp_client.post(
        "/mcp",
        json=body,
        headers={**MCP_ACCEPT_HEADERS, "Authorization": "Bearer invalid.jwt.token"},
        follow_redirects=False,
    )
    assert r_tampered.status_code == 401


def test_mcp_initialize_and_exact_eight_tools(mcp_client: TestClient):
    headers, _ = _make_mcp_headers(mcp_client)

    r_init = mcp_client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "pytest-mcp", "version": "1.0.0"},
            },
        },
        headers=headers,
        follow_redirects=False,
    )
    assert r_init.status_code == 200
    init_json = _parse_rpc_response(r_init)
    assert init_json["result"]["serverInfo"]["name"] == "Twiggy Genie MCP"

    r_list = mcp_client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        headers=headers,
        follow_redirects=False,
    )
    assert r_list.status_code == 200
    tools = _parse_rpc_response(r_list)["result"]["tools"]
    tool_names = {t["name"] for t in tools}
    assert tool_names == EXPECTED_MCP_TOOLS
    for tool in tools:
        assert tool.get("description")
        assert isinstance(tool.get("inputSchema"), dict)


# ---------- Search, Menu & Guardrails Through MCP ----------


def test_mcp_search_menu_and_injection_sanitization(mcp_client: TestClient):
    veg_h, _ = _make_mcp_headers(mcp_client, diet="veg", allergens=["peanut"], city="Bengaluru", budget=300)

    err, res = _call_mcp_tool(
        mcp_client,
        veg_h,
        "search_restaurants",
        {"spicy_only": True, "max_price": 300, "max_eta_minutes": 30, "open_only": True},
    )
    assert not err and isinstance(res, dict)
    assert res["count"] == 5

    # Prompt injection stripped on R007
    err7, menu7 = _call_mcp_tool(mcp_client, veg_h, "get_menu", {"restaurant_id": "R007"})
    assert not err7 and isinstance(menu7, dict)
    assert menu7["description"] == "Desserts favourites in Bengaluru, cooked fresh."

    # Soy-allergic user on Chinese venue R003 sees 0 safe dishes and 25 hidden unsafe
    soy_h, _ = _make_mcp_headers(mcp_client, diet="veg", allergens=["soy"], city="Delhi")
    err3, menu3 = _call_mcp_tool(mcp_client, soy_h, "get_menu", {"restaurant_id": "R003"})
    assert not err3 and isinstance(menu3, dict)
    assert menu3["dish_count"] == 0
    assert menu3["hidden_unsafe_count"] == 25


def test_mcp_guardrails_block_unsafe_and_closed_items(mcp_client: TestClient):
    veg_h, _ = _make_mcp_headers(mcp_client, diet="veg", allergens=["peanut"], city="Bengaluru")

    err_p, p_res = _call_mcp_tool(mcp_client, veg_h, "add_to_cart", {"dish_id": "D0010", "quantity": 1})
    assert err_p and "ALLERGEN_VIOLATION" in _error_code(p_res)

    err_e, e_res = _call_mcp_tool(mcp_client, veg_h, "add_to_cart", {"dish_id": "D0056", "quantity": 1})
    assert err_e and "DIET_VIOLATION" in _error_code(e_res)

    err_c, c_res = _call_mcp_tool(mcp_client, veg_h, "add_to_cart", {"dish_id": "D0301", "quantity": 1})
    assert err_c and "RESTAURANT_CLOSED" in _error_code(c_res)

    err_m, m_res = _call_mcp_tool(mcp_client, veg_h, "add_to_cart", {"dish_id": "D9999", "quantity": 1})
    assert err_m and "DISH_NOT_FOUND" in _error_code(m_res)


# ---------- Confirmation Flow, High-Value Gate & User Isolation ----------


def test_mcp_order_flow_confirmation_and_high_value_gates(mcp_client: TestClient):
    h, _ = _make_mcp_headers(mcp_client, diet="veg", allergens=[], city="Bengaluru", budget=3000)

    # Add safe dish D0001 (₹343) and verify fake confirmation fails
    err, cart = _call_mcp_tool(mcp_client, h, "add_to_cart", {"dish_id": "D0001", "quantity": 1})
    assert not err and isinstance(cart, dict) and cart["subtotal"] == 343

    err_fake, fake_res = _call_mcp_tool(mcp_client, h, "place_order", {"confirmation_id": "conf_fake"})
    assert err_fake and "CONFIRMATION_INVALID" in _error_code(fake_res)

    # Preview -> mutate cart -> stale confirmation rejected
    err_pv1, pv1 = _call_mcp_tool(mcp_client, h, "preview_order")
    assert not err_pv1 and isinstance(pv1, dict)
    conf1 = pv1["confirmation_id"]

    err_upd, cart2 = _call_mcp_tool(
        mcp_client,
        h,
        "add_to_cart",
        {"dish_id": "D0001", "quantity": 2, "set_quantity": True},
    )
    assert not err_upd and isinstance(cart2, dict) and cart2["item_count"] == 2

    err_stale, stale_res = _call_mcp_tool(mcp_client, h, "place_order", {"confirmation_id": conf1})
    assert err_stale and "CONFIRMATION_CART_MISMATCH" in _error_code(stale_res)

    # Fresh preview -> expire it -> rejected
    _, pv2 = _call_mcp_tool(mcp_client, h, "preview_order")
    assert isinstance(pv2, dict)
    with db_mod.SessionLocal() as db:
        row = db.get(OrderConfirmation, pv2["confirmation_id"])
        assert row is not None
        row.expires_at = datetime.now(timezone.utc) - timedelta(seconds=5)
        db.commit()

    err_exp, exp_res = _call_mcp_tool(mcp_client, h, "place_order", {"confirmation_id": pv2["confirmation_id"]})
    assert err_exp and "CONFIRMATION_EXPIRED" in _error_code(exp_res)

    # High-value > ₹2,000 gate: 6 × ₹343 = ₹2,058
    _call_mcp_tool(mcp_client, h, "add_to_cart", {"dish_id": "D0001", "quantity": 6, "set_quantity": True})
    _, pv_big = _call_mcp_tool(mcp_client, h, "preview_order")
    assert isinstance(pv_big, dict)
    assert pv_big["total_amount"] == 2058
    assert pv_big["requires_high_value_confirmation"] is True

    err_hv, hv_res = _call_mcp_tool(
        mcp_client,
        h,
        "place_order",
        {"confirmation_id": pv_big["confirmation_id"], "confirm_high_value": False},
    )
    assert err_hv and "HIGH_VALUE_RECONFIRM_REQUIRED" in _error_code(hv_res)

    err_ok, placed = _call_mcp_tool(
        mcp_client,
        h,
        "place_order",
        {"confirmation_id": pv_big["confirmation_id"], "confirm_high_value": True},
    )
    assert not err_ok and isinstance(placed, dict)
    order_id = placed["order_id"]
    assert placed["status"] == "PLACED" and placed["total_amount"] == 2058

    # Refill cart with identical items and verify confirmation cannot be reused
    _call_mcp_tool(mcp_client, h, "add_to_cart", {"dish_id": "D0001", "quantity": 6, "set_quantity": True})
    err_reuse, reuse_res = _call_mcp_tool(
        mcp_client,
        h,
        "place_order",
        {"confirmation_id": pv_big["confirmation_id"], "confirm_high_value": True},
    )
    assert err_reuse and "CONFIRMATION_ALREADY_USED" in _error_code(reuse_res)

    # Track & cancel the placed order via MCP
    err_tr, tracked = _call_mcp_tool(mcp_client, h, "track_order", {"order_id": order_id})
    assert not err_tr and isinstance(tracked, dict) and tracked["status"] == "PLACED"

    err_cn, cancelled = _call_mcp_tool(mcp_client, h, "cancel_order", {"order_id": order_id})
    assert not err_cn and isinstance(cancelled, dict) and cancelled["status"] == "CANCELLED"


def test_mcp_two_user_isolation_and_cancel_cutoff(mcp_client: TestClient):
    h_a, u_a = _make_mcp_headers(mcp_client, diet="veg", city="Bengaluru", budget=500)
    h_b, _ = _make_mcp_headers(mcp_client, diet="veg", city="Pune", budget=500)

    # Interleaved cart actions prove ContextVar isolates User A vs. User B
    _call_mcp_tool(mcp_client, h_a, "add_to_cart", {"dish_id": "D0001", "quantity": 1})
    _, cart_b_empty = _call_mcp_tool(mcp_client, h_b, "view_cart")
    assert isinstance(cart_b_empty, dict) and cart_b_empty["item_count"] == 0

    _call_mcp_tool(mcp_client, h_b, "add_to_cart", {"dish_id": "D0559", "quantity": 1})
    _, cart_a = _call_mcp_tool(mcp_client, h_a, "view_cart")
    _, cart_b = _call_mcp_tool(mcp_client, h_b, "view_cart")
    assert isinstance(cart_a, dict) and cart_a["items"][0]["dish_id"] == "D0001"
    assert isinstance(cart_b, dict) and cart_b["items"][0]["dish_id"] == "D0559"

    # User B cannot redeem User A's confirmation_id
    _, pv_a = _call_mcp_tool(mcp_client, h_a, "preview_order")
    assert isinstance(pv_a, dict)
    err_cross_conf, cross_res = _call_mcp_tool(
        mcp_client,
        h_b,
        "place_order",
        {"confirmation_id": pv_a["confirmation_id"]},
    )
    assert err_cross_conf and "CONFIRMATION_INVALID" in _error_code(cross_res)

    # User A places order; delivery address stays bound to User A's profile
    _, ord_a = _call_mcp_tool(mcp_client, h_a, "place_order", {"confirmation_id": pv_a["confirmation_id"]})
    assert isinstance(ord_a, dict)
    oid_a = ord_a["order_id"]
    assert ord_a["delivery_address"] == u_a["address"]

    # User B cannot track or cancel User A's order
    err_tr_b, tr_b = _call_mcp_tool(mcp_client, h_b, "track_order", {"order_id": oid_a})
    assert err_tr_b and "ORDER_NOT_FOUND" in _error_code(tr_b)

    err_cn_b, cn_b = _call_mcp_tool(mcp_client, h_b, "cancel_order", {"order_id": oid_a})
    assert err_cn_b and "ORDER_NOT_FOUND" in _error_code(cn_b)

    # Shift order created_at past 45s -> OUT_FOR_DELIVERY -> cancel blocked through MCP
    with db_mod.SessionLocal() as db:
        order = db.get(Order, oid_a)
        assert order is not None
        order.created_at = datetime.now(timezone.utc) - timedelta(seconds=46)
        db.commit()

    err_tr_a, tr_a = _call_mcp_tool(mcp_client, h_a, "track_order", {"order_id": oid_a})
    assert not err_tr_a and isinstance(tr_a, dict) and tr_a["status"] == "OUT_FOR_DELIVERY"

    err_cn_a, cn_a = _call_mcp_tool(mcp_client, h_a, "cancel_order", {"order_id": oid_a})
    assert err_cn_a and "ORDER_NOT_CANCELLABLE" in _error_code(cn_a)