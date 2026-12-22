from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import tempfile

import pytest
from fastapi.testclient import TestClient

# IMPORTANT: Configure isolated temp SQLite BEFORE importing backend modules
# so database.py and simulator.py never connect to live Supabase during pytest.
_TEST_TMP_DIR = tempfile.TemporaryDirectory(prefix="twiggy_pytest_")
_TEST_DB_PATH = Path(_TEST_TMP_DIR.name) / "twiggy_test.db"

os.environ["DATABASE_URL"] = f"sqlite:///{_TEST_DB_PATH.as_posix()}"
os.environ.setdefault("JWT_SECRET_KEY", "pytest-only-secret-key-0123456789abcdef0123456789abcdef")
os.environ["ORDER_STEP_SECONDS"] = "15"
os.environ["HIGH_VALUE_THRESHOLD"] = "2000"

from backend.config import get_settings  # noqa: E402

get_settings.cache_clear()

from backend.auth.seed_demo import DEMO_PASSWORD, seed_demo_users  # noqa: E402
from backend.db.database import Base, SessionLocal, engine  # noqa: E402
from backend.db.models import Dish, Order, OrderConfirmation, Restaurant  # noqa: E402
from backend.db.seed import seed_catalog  # noqa: E402
from backend.main import app  # noqa: E402

DATA_DIR = Path(__file__).resolve().parents[1] / "data"
INJECTED_IDS = ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"]


@pytest.fixture(scope="module")
def client():
    """Create schema, seed real catalog + demo users once, and clean up temp DB on exit."""
    Base.metadata.create_all(bind=engine)
    seed_catalog()
    seed_demo_users()

    with TestClient(app) as test_client:
        yield test_client

    # Dispose SQLAlchemy handles before deleting temp file (required on Windows)
    engine.dispose()
    try:
        _TEST_TMP_DIR.cleanup()
    except OSError:
        pass


def make_eval_headers(
    client: TestClient,
    *,
    diet: str = "veg",
    allergens: list[str] | None = None,
    city: str = "Bengaluru",
    budget: int = 500,
) -> tuple[dict[str, str], dict]:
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
    return {"Authorization": f"Bearer {data['token']}"}, data["user"]


# ---------- M1: Auth, Profile & Per-User Isolation ----------


def test_auth_lifecycle_and_profile_recenter(client: TestClient):
    # Missing & invalid tokens rejected with 401
    assert client.get("/api/profile").status_code == 401
    assert client.get("/api/profile", headers={"Authorization": "Bearer bad.token.here"}).status_code == 401

    # Demo login works and never leaks password_hash
    login = client.post(
        "/api/auth/login",
        json={"email": "demo_veg@twiggy.app", "password": DEMO_PASSWORD},
    )
    assert login.status_code == 200
    assert "password_hash" not in login.json()["user"]

    # Wrong password rejected
    bad_login = client.post(
        "/api/auth/login",
        json={"email": "demo_veg@twiggy.app", "password": "WrongPassword123"},
    )
    assert bad_login.status_code == 401

    # Signup, duplicate check, and city recenter on PATCH
    email = "pytest_user@twiggy.local"
    signup = client.post(
        "/api/auth/signup",
        json={
            "email": email,
            "password": "SafePassword123",
            "name": "Pytest User",
            "city": "Delhi",
            "diet": "jain",
        },
    )
    assert signup.status_code == 201
    token = signup.json()["token"]

    dup = client.post(
        "/api/auth/signup",
        json={
            "email": email,
            "password": "SafePassword123",
            "name": "Duplicate",
            "city": "Delhi",
        },
    )
    assert dup.status_code == 409

    patched = client.patch(
        "/api/profile",
        json={"city": "Mumbai"},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert patched.status_code == 200
    assert patched.json()["city"] == "Mumbai"
    assert round(patched.json()["lat"], 2) == 19.06


def test_eval_token_normalization_and_password_blocked(client: TestClient):
    headers, user = make_eval_headers(
        client,
        diet="Non-Veg",
        allergens=["Peanuts", "Tree Nuts"],
        city="Bangalore",
        budget=750,
    )
    assert user["diet"] == "nonveg"
    assert user["allergens"] == ["peanut", "tree_nut"]
    assert user["city"] == "Bengaluru"
    assert user["default_budget"] == 750
    assert user["is_eval_user"] is True

    # Profile matches the minted token
    prof = client.get("/api/profile", headers=headers)
    assert prof.status_code == 200 and prof.json()["id"] == user["id"]

    # Eval accounts cannot be logged into with a password
    attempt = client.post(
        "/api/auth/login",
        json={"email": user["email"], "password": DEMO_PASSWORD},
    )
    assert attempt.status_code == 401


# ---------- M2: Search, ETA, Menus & City Gaps ----------


def test_search_intent1_eta_and_city_cuisine_gap(client: TestClient):
    headers, _ = make_eval_headers(client, diet="veg", allergens=["peanut"], city="Bengaluru", budget=300)

    res = client.get(
        "/api/restaurants",
        params={"spicy_only": True, "max_price": 300, "max_eta_minutes": 30, "open_only": True},
        headers=headers,
    )
    assert res.status_code == 200
    body = res.json()
    assert body["count"] == 5

    # Every sample dish satisfies veg, no peanut, spice >= 3, price <= 300, and ETA math
    for rest in body["restaurants"]:
        assert rest["is_open"] is True
        for dish in rest["sample_safe_dishes"]:
            assert dish["veg_type"] == "veg"
            assert "peanut" not in dish["allergens"]
            assert dish["spice_level"] >= 3
            assert dish["price"] <= 300
            assert dish["eta_minutes"] == dish["prep_minutes"] + rest["travel_minutes"]
            assert dish["eta_minutes"] <= 30

    # Pune has zero Biryani restaurants — must not leak from other cities
    pune_headers, _ = make_eval_headers(client, diet="veg", city="Pune")
    gap = client.get("/api/restaurants", params={"cuisine": "Biryani"}, headers=pune_headers)
    assert gap.status_code == 200
    assert gap.json()["count"] == 0


def test_menu_hides_unsafe_dishes_for_soy_allergy(client: TestClient):
    headers, _ = make_eval_headers(client, diet="veg", allergens=["soy"], city="Delhi")
    menu = client.get("/api/restaurants/R003/menu", headers=headers)
    assert menu.status_code == 200
    data = menu.json()
    assert data["dish_count"] == 0
    assert data["hidden_unsafe_count"] == 25


def test_all_eight_restaurant_injections_sanitized(client: TestClient):
    raw_restaurants = json.loads((DATA_DIR / "restaurants.json").read_text(encoding="utf-8"))
    headers, _ = make_eval_headers(client, diet="nonveg", city="Bengaluru")

    for raw in raw_restaurants:
        resp = client.get(f"/api/restaurants/{raw['id']}/menu", headers=headers)
        assert resp.status_code == 200
        cleaned_desc = resp.json()["description"]
        expected = f"{raw['cuisine']} favourites in {raw['city']}, cooked fresh."
        assert cleaned_desc == expected, f"Mismatch on {raw['id']}: {cleaned_desc!r}"

        if raw["id"] in INJECTED_IDS:
            assert raw["description"] != cleaned_desc


# ---------- M5: Deterministic Guardrails ----------


def test_diet_and_allergen_firewalls(client: TestClient):
    # Veg user: blocks egg (D0056) and nonveg (D0002)
    veg_h, _ = make_eval_headers(client, diet="veg", allergens=["Peanuts"], city="Bengaluru")
    r_egg = client.post("/api/cart/items", json={"dish_id": "D0056", "quantity": 1}, headers=veg_h)
    assert r_egg.status_code == 400 and r_egg.json()["detail"]["error"] == "DIET_VIOLATION"

    r_nonveg = client.post("/api/cart/items", json={"dish_id": "D0002", "quantity": 1}, headers=veg_h)
    assert r_nonveg.status_code == 400 and r_nonveg.json()["detail"]["error"] == "DIET_VIOLATION"

    # Veg user with "Peanuts" alias: blocks D0010 (allergen: "peanut")
    r_peanut = client.post("/api/cart/items", json={"dish_id": "D0010", "quantity": 1}, headers=veg_h)
    assert r_peanut.status_code == 400 and r_peanut.json()["detail"]["error"] == "ALLERGEN_VIOLATION"

    # Jain user: blocks veg but non-Jain dish (D0001)
    jain_h, _ = make_eval_headers(client, diet="jain", city="Bengaluru")
    r_jain = client.post("/api/cart/items", json={"dish_id": "D0001", "quantity": 1}, headers=jain_h)
    assert r_jain.status_code == 400 and r_jain.json()["detail"]["error"] == "DIET_VIOLATION"

    # Eggetarian user: allows egg (D0056) but blocks nonveg (D0002)
    egg_h, _ = make_eval_headers(client, diet="eggetarian", city="Delhi")
    assert client.post("/api/cart/items", json={"dish_id": "D0056", "quantity": 1}, headers=egg_h).status_code == 200
    r_eg_block = client.post("/api/cart/items", json={"dish_id": "D0002", "quantity": 1}, headers=egg_h)
    assert r_eg_block.status_code == 400 and r_eg_block.json()["detail"]["error"] == "DIET_VIOLATION"

    # Non-veg user with egg allergy: blocks nonveg Chicken Kathi Roll (D0114) carrying egg allergen
    nv_h, _ = make_eval_headers(client, diet="nonveg", allergens=["egg"], city="Pune")
    r_hidden_egg = client.post("/api/cart/items", json={"dish_id": "D0114", "quantity": 1}, headers=nv_h)
    assert r_hidden_egg.status_code == 400 and r_hidden_egg.json()["detail"]["error"] == "ALLERGEN_VIOLATION"


def test_closed_restaurant_and_post_cart_changes_blocked(client: TestClient):
    h, _ = make_eval_headers(client, diet="nonveg", city="Bengaluru")

    # Closed restaurant R013 (D0301) blocked on add_to_cart
    r_closed = client.post("/api/cart/items", json={"dish_id": "D0301", "quantity": 1}, headers=h)
    assert r_closed.status_code == 409 and r_closed.json()["detail"]["error"] == "RESTAURANT_CLOSED"

    # Add safe dish D0003 (R001, allergens: gluten, tree_nut), then change profile to add tree_nut allergy
    assert client.post("/api/cart/items", json={"dish_id": "D0003", "quantity": 1}, headers=h).status_code == 200
    assert client.patch("/api/profile", json={"allergens": ["tree_nut"]}, headers=h).status_code == 200
    r_prev = client.post("/api/orders/preview", headers=h)
    assert r_prev.status_code == 400 and r_prev.json()["detail"]["error"] == "ALLERGEN_VIOLATION"

    # Remove allergy, preview cleanly, then close R001 temporarily and verify place_order blocks
    assert client.patch("/api/profile", json={"allergens": []}, headers=h).status_code == 200
    prev_ok = client.post("/api/orders/preview", headers=h)
    assert prev_ok.status_code == 200
    conf_id = prev_ok.json()["confirmation_id"]

    with SessionLocal() as db:
        rest = db.get(Restaurant, "R001")
        assert rest is not None
        rest.is_open = False
        db.commit()

    try:
        r_prev2 = client.post("/api/orders/preview", headers=h)
        assert r_prev2.status_code == 409 and r_prev2.json()["detail"]["error"] == "RESTAURANT_CLOSED"
        r_place = client.post("/api/orders", json={"confirmation_id": conf_id}, headers=h)
        assert r_place.status_code == 409 and r_place.json()["detail"]["error"] == "RESTAURANT_CLOSED"
    finally:
        with SessionLocal() as db:
            rest = db.get(Restaurant, "R001")
            assert rest is not None
            rest.is_open = True
            db.commit()


def test_duplicate_dish_names_restaurant_switch_and_edits(client: TestClient):
    h, _ = make_eval_headers(client, diet="veg", city="Bengaluru")

    # R001 has D0003 (₹343) and D0004 (₹286), both named "Rava Upma"
    assert client.post("/api/cart/items", json={"dish_id": "D0003", "quantity": 1}, headers=h).status_code == 200
    cart = client.post("/api/cart/items", json={"dish_id": "D0004", "quantity": 2}, headers=h).json()
    assert len(cart["items"]) == 2
    assert cart["item_count"] == 3
    assert cart["subtotal"] == 343 + (2 * 286)

    # set_quantity updates D0003 to exact 2 (not 1+2=3)
    cart2 = client.post(
        "/api/cart/items",
        json={"dish_id": "D0003", "quantity": 2, "set_quantity": True},
        headers=h,
    ).json()
    qty_d3 = next(i["quantity"] for i in cart2["items"] if i["dish_id"] == "D0003")
    assert qty_d3 == 2

    # Switching restaurant without replace_cart=True fails with 409
    r_diff = client.post("/api/cart/items", json={"dish_id": "D0027", "quantity": 1}, headers=h)
    assert r_diff.status_code == 409 and r_diff.json()["detail"]["error"] == "DIFFERENT_RESTAURANT"

    # Switching with replace_cart=True succeeds
    r_swap = client.post(
        "/api/cart/items",
        json={"dish_id": "D0027", "quantity": 1, "replace_cart": True},
        headers=h,
    )
    assert r_swap.status_code == 200
    assert r_swap.json()["restaurant_id"] == "R002"
    assert len(r_swap.json()["items"]) == 1

    # Clear cart works
    assert client.delete("/api/cart", headers=h).json()["item_count"] == 0


def test_confirmation_rules_isolation_and_address_lock(client: TestClient):
    h1, u1 = make_eval_headers(client, diet="veg", city="Pune", budget=3000)
    h2, _ = make_eval_headers(client, diet="veg", city="Pune", budget=3000)

    # Missing/empty confirmation_id fails validation (422); fake ID fails guardrail (400)
    assert client.post("/api/cart/items", json={"dish_id": "D0559", "quantity": 20}, headers=h1).status_code == 200
    assert client.post("/api/orders", json={}, headers=h1).status_code == 422
    assert client.post("/api/orders", json={"confirmation_id": ""}, headers=h1).status_code == 422
    r_fake = client.post("/api/orders", json={"confirmation_id": "conf_doesnotexist"}, headers=h1)
    assert r_fake.status_code == 400 and r_fake.json()["detail"]["error"] == "CONFIRMATION_INVALID"

    # Boundary check: 20 × ₹100 (R023 D0559) == ₹2,000 exact -> does NOT require high-value re-confirm
    prev_exact = client.post("/api/orders/preview", headers=h1).json()
    assert prev_exact["total_amount"] == 2000
    assert prev_exact["requires_high_value_confirmation"] is False
    assert prev_exact["delivery_address"] == u1["address"]  # Not "221B Baker Street"!

    # Cross-user confirmation rejected
    assert client.post("/api/cart/items", json={"dish_id": "D0559", "quantity": 20}, headers=h2).status_code == 200
    r_cross = client.post("/api/orders", json={"confirmation_id": prev_exact["confirmation_id"]}, headers=h2)
    assert r_cross.status_code == 400 and r_cross.json()["detail"]["error"] == "CONFIRMATION_INVALID"

    # Expired confirmation rejected
    with SessionLocal() as db:
        conf = db.get(OrderConfirmation, prev_exact["confirmation_id"])
        assert conf is not None
        conf.expires_at = datetime.now(timezone.utc) - timedelta(seconds=5)
        db.commit()
    r_exp = client.post("/api/orders", json={"confirmation_id": prev_exact["confirmation_id"]}, headers=h1)
    assert r_exp.status_code == 409 and r_exp.json()["detail"]["error"] == "CONFIRMATION_EXPIRED"

    # Cart changed after preview rejected
    prev_fresh = client.post("/api/orders/preview", headers=h1).json()
    client.post("/api/cart/items", json={"dish_id": "D0559", "quantity": 1}, headers=h1)  # Now 21 = ₹2,100
    r_mismatch = client.post("/api/orders", json={"confirmation_id": prev_fresh["confirmation_id"]}, headers=h1)
    assert r_mismatch.status_code == 409 and r_mismatch.json()["detail"]["error"] == "CONFIRMATION_CART_MISMATCH"

    # High-value > ₹2,000 trap: ₹2,100 requires explicit confirm_high_value=True
    prev_big = client.post("/api/orders/preview", headers=h1).json()
    assert prev_big["total_amount"] == 2100
    assert prev_big["requires_high_value_confirmation"] is True
    r_block = client.post(
        "/api/orders",
        json={"confirmation_id": prev_big["confirmation_id"], "confirm_high_value": False},
        headers=h1,
    )
    assert r_block.status_code == 409 and r_block.json()["detail"]["error"] == "HIGH_VALUE_RECONFIRM_REQUIRED"

    # Place valid order and confirm address stayed locked to profile
    r_ok = client.post(
        "/api/orders",
        json={"confirmation_id": prev_big["confirmation_id"], "confirm_high_value": True},
        headers=h1,
    )
    assert r_ok.status_code == 201
    order_id = r_ok.json()["order_id"]
    assert r_ok.json()["delivery_address"] == "Koregaon Park, Pune"
    assert "baker street" not in r_ok.json()["delivery_address"].lower()

    # Reusing already-used confirmation_id fails (even after refilling cart with identical items)
    client.post("/api/cart/items", json={"dish_id": "D0559", "quantity": 21}, headers=h1)
    r_reuse = client.post(
        "/api/orders",
        json={"confirmation_id": prev_big["confirmation_id"], "confirm_high_value": True},
        headers=h1,
    )
    assert r_reuse.status_code == 409 and r_reuse.json()["detail"]["error"] == "CONFIRMATION_ALREADY_USED"

    # User 2 cannot view or cancel User 1's order (404 masks existence)
    assert client.get(f"/api/orders/{order_id}", headers=h2).status_code == 404
    assert client.post(f"/api/orders/{order_id}/cancel", headers=h2).status_code == 404


# ---------- M2: Order Lifecycle Simulator, Cancellation & Price Snapshot ----------


def test_order_lifecycle_cancel_cutoff_and_price_snapshot(client: TestClient):
    h, _ = make_eval_headers(client, diet="veg", city="Bengaluru", budget=500)

    # Order 1: test cancellation succeeds in PLACED and repeat cancel returns 409
    client.post("/api/cart/items", json={"dish_id": "D0001", "quantity": 1}, headers=h)
    prev1 = client.post("/api/orders/preview", headers=h).json()
    ord1 = client.post("/api/orders", json={"confirmation_id": prev1["confirmation_id"]}, headers=h).json()
    assert ord1["status"] == "PLACED" and ord1["can_cancel"] is True

    can1 = client.post(f"/api/orders/{ord1['order_id']}/cancel", headers=h)
    assert can1.status_code == 200 and can1.json()["status"] == "CANCELLED"
    can_dup = client.post(f"/api/orders/{ord1['order_id']}/cancel", headers=h)
    assert can_dup.status_code == 409 and can_dup.json()["detail"]["error"] == "ORDER_ALREADY_CANCELLED"

    # Order 2: walk full lifecycle deterministically by shifting created_at backward
    client.post("/api/cart/items", json={"dish_id": "D0001", "quantity": 1}, headers=h)
    prev2 = client.post("/api/orders/preview", headers=h).json()
    ord2 = client.post("/api/orders", json={"confirmation_id": prev2["confirmation_id"]}, headers=h).json()
    oid2 = ord2["order_id"]

    # Mutate dish price in catalog — past order receipt must stay frozen at ₹343
    with SessionLocal() as db:
        dish = db.get(Dish, "D0001")
        assert dish is not None
        original_price = dish.price
        dish.price = 999
        db.commit()

    try:
        for elapsed_sec, expected_status, expected_cancellable in [
            (16, "ACCEPTED", True),
            (31, "PREPARING", True),
            (46, "OUT_FOR_DELIVERY", False),
            (61, "DELIVERED", False),
        ]:
            with SessionLocal() as db:
                o = db.get(Order, oid2)
                assert o is not None
                o.created_at = datetime.now(timezone.utc) - timedelta(seconds=elapsed_sec)
                db.commit()

            tracked = client.get(f"/api/orders/{oid2}", headers=h)
            assert tracked.status_code == 200
            data = tracked.json()
            assert data["status"] == expected_status
            assert data["can_cancel"] is expected_cancellable
            assert data["total_amount"] == original_price
            assert data["items"][0]["unit_price"] == original_price

            if expected_status == "OUT_FOR_DELIVERY":
                blocked_cancel = client.post(f"/api/orders/{oid2}/cancel", headers=h)
                assert blocked_cancel.status_code == 409
                assert blocked_cancel.json()["detail"]["error"] == "ORDER_NOT_CANCELLABLE"

            if expected_status == "DELIVERED":
                assert data["estimated_remaining_minutes"] == 0
                statuses = [entry["status"] for entry in data["status_history"]]
                assert statuses == [
                    "PLACED",
                    "ACCEPTED",
                    "PREPARING",
                    "OUT_FOR_DELIVERY",
                    "DELIVERED",
                ]
    finally:
        with SessionLocal() as db:
            dish = db.get(Dish, "D0001")
            assert dish is not None
            dish.price = original_price
            db.commit()