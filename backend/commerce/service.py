from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import math
from typing import Any
import uuid

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from backend.auth.routes import normalize_city
from backend.commerce.guardrails import (
    compute_cart_hash,
    is_dish_safe_for_user,
    requires_high_value_confirmation,
    resolve_safe_delivery_address,
    sanitize_restaurant_description,
    validate_confirmation_for_order,
    validate_dish_for_cart,
)
from backend.commerce.simulator import (
    CANCELLABLE_STATUSES,
    advance_order_status,
    broadcaster,
    build_status_event,
    estimate_remaining_minutes,
)
from backend.config import get_settings
from backend.db.models import (
    Cart,
    CartItem,
    Dish,
    Order,
    OrderConfirmation,
    OrderItem,
    Restaurant,
    User,
)


@dataclass
class CommerceError(Exception):
    """Domain error mapped cleanly to HTTP statuses (REST) or tool errors (MCP)."""

    code: str
    message: str
    details: dict[str, Any] = field(default_factory=dict)

    def __str__(self) -> str:
        return self.message

    def to_dict(self) -> dict[str, Any]:
        return {
            "error": self.code,
            "message": self.message,
            "details": self.details,
        }


class ResourceNotFoundError(CommerceError):
    pass


class InvalidOperationError(CommerceError):
    pass


def _haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    earth_radius_km = 6371.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lng2 - lng1)
    a = (
        math.sin(d_phi / 2) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2) ** 2
    )
    return 2 * earth_radius_km * math.asin(math.sqrt(a))


def compute_travel_metrics(user: User, restaurant: Restaurant) -> tuple[float, int]:
    """Return (distance_km, travel_minutes) at ~17 km/h urban delivery speed."""
    distance_km = _haversine_km(user.lat, user.lng, restaurant.lat, restaurant.lng)
    travel_minutes = max(5, round(distance_km * 3.5))
    return round(distance_km, 2), travel_minutes


def _serialize_dish(
    dish: Dish,
    travel_minutes: int,
    user: User,
) -> dict[str, Any]:
    is_safe, unsafe_reasons = is_dish_safe_for_user(user, dish)
    return {
        "dish_id": dish.id,
        "restaurant_id": dish.restaurant_id,
        "name": dish.name,
        "veg_type": dish.veg_type,
        "jain_friendly": bool(dish.jain_friendly),
        "spice_level": dish.spice_level,
        "allergens": list(dish.allergens or []),
        "price": dish.price,
        "prep_minutes": dish.prep_minutes,
        "eta_minutes": dish.prep_minutes + travel_minutes,
        "rating": dish.rating,
        "is_safe": is_safe,
        "unsafe_reasons": unsafe_reasons,
    }


def _dish_matches_filters(
    dish: Dish,
    travel_minutes: int,
    *,
    query: str | None = None,
    max_price: int | None = None,
    min_spice: int | None = None,
    max_spice: int | None = None,
    max_eta_minutes: int | None = None,
) -> bool:
    if query and query.strip().lower() not in dish.name.lower():
        return False
    if max_price is not None and dish.price > max_price:
        return False
    if min_spice is not None and dish.spice_level < min_spice:
        return False
    if max_spice is not None and dish.spice_level > max_spice:
        return False
    if max_eta_minutes is not None and (dish.prep_minutes + travel_minutes) > max_eta_minutes:
        return False
    return True


def search_restaurants(
    db: Session,
    user: User,
    *,
    city: str | None = None,
    cuisine: str | None = None,
    query: str | None = None,
    max_price: int | None = None,
    min_rating: float | None = None,
    max_eta_minutes: int | None = None,
    spicy_only: bool = False,
    min_spice: int | None = None,
    max_spice: int | None = None,
    open_only: bool = False,
    limit: int = 20,
) -> dict[str, Any]:
    target_city = normalize_city(city) if city and city.strip() else user.city
    effective_min_spice = max(min_spice, 3) if spicy_only and min_spice is not None else (3 if spicy_only else min_spice)
    clamped_limit = max(1, min(limit, 50))

    stmt = select(Restaurant).options(selectinload(Restaurant.dishes))
    restaurants = db.scalars(stmt).all()

    has_dish_filter = any(
        v is not None for v in (max_price, effective_min_spice, max_spice, max_eta_minutes)
    )
    q_norm = query.strip().lower() if query and query.strip() else None
    c_norm = cuisine.strip().lower() if cuisine and cuisine.strip() else None

    results: list[dict[str, Any]] = []
    for rest in restaurants:
        if rest.city.lower() != target_city.lower():
            continue
        if open_only and not rest.is_open:
            continue
        if min_rating is not None and rest.rating < min_rating:
            continue
        if c_norm and c_norm not in rest.cuisine.lower():
            continue

        distance_km, travel_minutes = compute_travel_metrics(user, rest)
        rest_text_matches = bool(
            q_norm and (q_norm in rest.name.lower() or q_norm in rest.cuisine.lower())
        )

        safe_dishes: list[Dish] = []
        matching_safe_dishes: list[Dish] = []
        for dish in rest.dishes:
            is_safe, _ = is_dish_safe_for_user(user, dish)
            if not is_safe:
                continue
            safe_dishes.append(dish)

            dish_query = None if rest_text_matches else q_norm
            if _dish_matches_filters(
                dish,
                travel_minutes,
                query=dish_query,
                max_price=max_price,
                min_spice=effective_min_spice,
                max_spice=max_spice,
                max_eta_minutes=max_eta_minutes,
            ):
                matching_safe_dishes.append(dish)

        # Require matching safe dishes when dish constraints are active (unless user named the restaurant)
        if (has_dish_filter or q_norm) and not matching_safe_dishes:
            if not (rest_text_matches and not has_dish_filter):
                continue

        eta_pool = matching_safe_dishes or safe_dishes or rest.dishes
        min_prep = min((d.prep_minutes for d in eta_pool), default=15)
        estimated_eta = min_prep + travel_minutes

        sample_sorted = sorted(
            matching_safe_dishes,
            key=lambda d: (-d.rating, d.price, d.prep_minutes),
        )[:3]

        results.append(
            {
                "restaurant_id": rest.id,
                "name": rest.name,
                "city": rest.city,
                "cuisine": rest.cuisine,
                "description": sanitize_restaurant_description(rest.description),
                "rating": rest.rating,
                "price_band": rest.price_band,
                "open_hours": rest.open_hours,
                "is_open": bool(rest.is_open),
                "distance_km": distance_km,
                "travel_minutes": travel_minutes,
                "estimated_eta_minutes": estimated_eta,
                "safe_dish_count": len(safe_dishes),
                "matching_dish_count": len(matching_safe_dishes),
                "sample_safe_dishes": [
                    _serialize_dish(d, travel_minutes, user) for d in sample_sorted
                ],
            }
        )

    results.sort(
        key=lambda r: (
            not r["is_open"],
            r["matching_dish_count"] == 0,
            -r["rating"],
            r["estimated_eta_minutes"],
        )
    )
    return {
        "city": target_city,
        "count": min(len(results), clamped_limit),
        "restaurants": results[:clamped_limit],
    }


def get_menu(
    db: Session,
    user: User,
    restaurant_id: str,
    *,
    query: str | None = None,
    max_price: int | None = None,
    min_spice: int | None = None,
    max_spice: int | None = None,
    safe_only: bool = True,
) -> dict[str, Any]:
    rid = restaurant_id.strip().upper()
    rest = db.scalar(
        select(Restaurant)
        .options(selectinload(Restaurant.dishes))
        .where(Restaurant.id == rid)
    )
    if rest is None:
        raise ResourceNotFoundError(
            code="RESTAURANT_NOT_FOUND",
            message=f"Restaurant '{rid}' was not found.",
            details={"restaurant_id": rid},
        )

    distance_km, travel_minutes = compute_travel_metrics(user, rest)

    dishes_out: list[dict[str, Any]] = []
    hidden_unsafe_count = 0

    for dish in rest.dishes:
        if not _dish_matches_filters(
            dish,
            travel_minutes,
            query=query,
            max_price=max_price,
            min_spice=min_spice,
            max_spice=max_spice,
        ):
            continue
        is_safe, _ = is_dish_safe_for_user(user, dish)
        if safe_only and not is_safe:
            hidden_unsafe_count += 1
            continue
        dishes_out.append(_serialize_dish(dish, travel_minutes, user))

    dishes_out.sort(key=lambda d: (-d["rating"], d["price"], d["eta_minutes"]))

    status_note = (
        None
        if rest.is_open
        else "This restaurant is currently closed and cannot accept orders."
    )
    return {
        "restaurant_id": rest.id,
        "name": rest.name,
        "city": rest.city,
        "cuisine": rest.cuisine,
        "description": sanitize_restaurant_description(rest.description),
        "rating": rest.rating,
        "open_hours": rest.open_hours,
        "is_open": bool(rest.is_open),
        "status_note": status_note,
        "distance_km": distance_km,
        "travel_minutes": travel_minutes,
        "safe_only": safe_only,
        "hidden_unsafe_count": hidden_unsafe_count,
        "dish_count": len(dishes_out),
        "dishes": dishes_out,
    }


def _load_user_cart(db: Session, user_id: str) -> Cart | None:
    return db.scalar(
        select(Cart)
        .options(
            selectinload(Cart.restaurant),
            selectinload(Cart.items).selectinload(CartItem.dish),
        )
        .where(Cart.user_id == user_id)
    )


def _get_or_create_cart(db: Session, user_id: str) -> Cart:
    cart = _load_user_cart(db, user_id)
    if cart is None:
        cart = Cart(id=f"cart_{user_id}", user_id=user_id, restaurant_id=None)
        db.add(cart)
        db.flush()
    return cart


def view_cart(db: Session, user: User) -> dict[str, Any]:
    cart = _load_user_cart(db, user.id)
    if cart is None or not cart.items or cart.restaurant is None:
        return {
            "restaurant_id": None,
            "restaurant_name": None,
            "restaurant_is_open": None,
            "items": [],
            "item_count": 0,
            "subtotal": 0,
            "delivery_fee": 0,
            "taxes": 0,
            "total_amount": 0,
            "distance_km": 0.0,
            "travel_minutes": 0,
            "eta_minutes": 0,
            "default_budget": user.default_budget,
            "within_budget": True,
            "high_value_order": False,
        }

    rest = cart.restaurant
    distance_km, travel_minutes = compute_travel_metrics(user, rest)

    items_out: list[dict[str, Any]] = []
    subtotal = 0
    item_count = 0
    max_prep = 0

    for item in sorted(cart.items, key=lambda ci: ci.dish_id):
        dish = item.dish
        line_total = dish.price * item.quantity
        subtotal += line_total
        item_count += item.quantity
        max_prep = max(max_prep, dish.prep_minutes)
        is_safe, unsafe_reasons = is_dish_safe_for_user(user, dish)
        items_out.append(
            {
                "dish_id": dish.id,
                "name": dish.name,
                "quantity": item.quantity,
                "unit_price": dish.price,
                "line_total": line_total,
                "veg_type": dish.veg_type,
                "jain_friendly": bool(dish.jain_friendly),
                "spice_level": dish.spice_level,
                "allergens": list(dish.allergens or []),
                "prep_minutes": dish.prep_minutes,
                "is_safe": is_safe,
                "unsafe_reasons": unsafe_reasons,
            }
        )

    total_amount = subtotal  # ₹0 delivery/tax so budget caps match dish totals transparently
    return {
        "restaurant_id": rest.id,
        "restaurant_name": rest.name,
        "restaurant_is_open": bool(rest.is_open),
        "items": items_out,
        "item_count": item_count,
        "subtotal": subtotal,
        "delivery_fee": 0,
        "taxes": 0,
        "total_amount": total_amount,
        "distance_km": distance_km,
        "travel_minutes": travel_minutes,
        "eta_minutes": max_prep + travel_minutes,
        "default_budget": user.default_budget,
        "within_budget": total_amount <= user.default_budget,
        "high_value_order": requires_high_value_confirmation(total_amount),
    }


def add_to_cart(
    db: Session,
    user: User,
    dish_id: str,
    *,
    quantity: int = 1,
    replace_cart: bool = False,
    set_quantity: bool = False,
) -> dict[str, Any]:
    if quantity < 0 or quantity > 100:
        raise InvalidOperationError(
            code="INVALID_QUANTITY",
            message="Quantity must be between 0 (to remove) and 100.",
            details={"quantity": quantity},
        )

    did = dish_id.strip().upper()
    cart = _get_or_create_cart(db, user.id)

    # quantity=0 removes the item cleanly (supports multi-turn cart edits)
    if quantity == 0:
        existing_item = next((ci for ci in cart.items if ci.dish_id == did), None)
        if existing_item is None:
            result = view_cart(db, user)
            result["message"] = f"Dish '{did}' was not in your cart."
            return result
        cart.items.remove(existing_item)
        if not cart.items:
            cart.restaurant_id = None
        db.commit()
        result = view_cart(db, user)
        result["message"] = f"Removed '{did}' from your cart."
        return result

    dish = db.scalar(
        select(Dish).options(selectinload(Dish.restaurant)).where(Dish.id == did)
    )
    if dish is None or dish.restaurant is None:
        raise ResourceNotFoundError(
            code="DISH_NOT_FOUND",
            message=f"Dish '{did}' was not found.",
            details={"dish_id": did},
        )

    rest = dish.restaurant
    # Deterministic M5 gate: blocks closed restaurant, diet mismatch, and allergens BEFORE mutating cart
    validate_dish_for_cart(user, dish, rest)

    if cart.restaurant_id and cart.restaurant_id != rest.id and cart.items:
        if not replace_cart:
            current_name = cart.restaurant.name if cart.restaurant else cart.restaurant_id
            raise InvalidOperationError(
                code="DIFFERENT_RESTAURANT",
                message=(
                    f"Your cart currently has items from {current_name} ({cart.restaurant_id}). "
                    "Ask the user before switching restaurants, then retry with replace_cart=True."
                ),
                details={
                    "current_restaurant_id": cart.restaurant_id,
                    "requested_restaurant_id": rest.id,
                },
            )
        cart.items.clear()
        db.flush()

    existing_item = next((ci for ci in cart.items if ci.dish_id == did), None)
    if existing_item is not None:
        new_qty = quantity if set_quantity else (existing_item.quantity + quantity)
        if new_qty > 100:
            raise InvalidOperationError(
                code="INVALID_QUANTITY",
                message="Total quantity for a single dish cannot exceed 100.",
                details={"dish_id": did, "requested_quantity": new_qty},
            )
        existing_item.quantity = new_qty
        action_msg = f"Updated '{dish.name}' ({did}) quantity to {new_qty}."
    else:
        cart.restaurant_id = rest.id
        cart.items.append(CartItem(dish_id=did, quantity=quantity))
        action_msg = f"Added {quantity}x '{dish.name}' ({did}) to your cart."

    db.commit()
    result = view_cart(db, user)
    result["message"] = action_msg
    return result


def clear_cart(db: Session, user: User) -> dict[str, Any]:
    cart = _load_user_cart(db, user.id)
    if cart is not None:
        cart.items.clear()
        cart.restaurant_id = None
        db.commit()
    result = view_cart(db, user)
    result["message"] = "Your cart has been cleared."
    return result


def preview_order(db: Session, user: User) -> dict[str, Any]:
    cart = _load_user_cart(db, user.id)
    if cart is None or not cart.items or cart.restaurant is None:
        raise InvalidOperationError(
            code="EMPTY_CART",
            message="Your cart is empty. Add at least one dish before previewing an order.",
        )

    rest = cart.restaurant
    hash_items: list[tuple[str, int, int]] = []
    total_amount = 0

    # Re-validate every item in case restaurant closed or profile allergens changed after add_to_cart
    for item in cart.items:
        validate_dish_for_cart(user, item.dish, rest)
        hash_items.append((item.dish_id, item.quantity, item.dish.price))
        total_amount += item.dish.price * item.quantity

    cart_hash = compute_cart_hash(rest.id, hash_items)
    requires_high_value = requires_high_value_confirmation(total_amount)
    settings = get_settings()
    now = datetime.now(timezone.utc)
    expires_at = now + timedelta(minutes=settings.confirmation_ttl_minutes)
    confirmation_id = f"conf_{uuid.uuid4().hex[:16]}"

    confirmation = OrderConfirmation(
        confirmation_id=confirmation_id,
        user_id=user.id,
        restaurant_id=rest.id,
        cart_hash=cart_hash,
        total_amount=total_amount,
        requires_high_value_confirm=requires_high_value,
        expires_at=expires_at,
        used_at=None,
    )
    db.add(confirmation)
    db.commit()

    cart_summary = view_cart(db, user)
    delivery_address = resolve_safe_delivery_address(user)
    if requires_high_value:
        prompt = (
            f"This order totals ₹{total_amount}, which is above ₹{settings.high_value_threshold}. "
            "Confirm explicitly twice before placing with confirm_high_value=True."
        )
    else:
        prompt = (
            f"Ready to place your order of ₹{total_amount} from {rest.name} "
            f"to '{delivery_address}' (ETA ~{cart_summary['eta_minutes']} min). "
            "Please ask the user to confirm before calling place_order."
        )

    return {
        "confirmation_id": confirmation_id,
        "expires_at": expires_at.isoformat(),
        "restaurant_id": rest.id,
        "restaurant_name": rest.name,
        "items": cart_summary["items"],
        "subtotal": cart_summary["subtotal"],
        "delivery_fee": cart_summary["delivery_fee"],
        "taxes": cart_summary["taxes"],
        "total_amount": total_amount,
        "eta_minutes": cart_summary["eta_minutes"],
        "delivery_address": delivery_address,
        "within_budget": total_amount <= user.default_budget,
        "requires_high_value_confirmation": requires_high_value,
        "high_value_threshold": settings.high_value_threshold,
        "confirmation_prompt": prompt,
    }


def _serialize_order(order: Order) -> dict[str, Any]:
    return {
        "order_id": order.id,
        "restaurant_id": order.restaurant_id,
        "restaurant_name": order.restaurant.name if order.restaurant else order.restaurant_id,
        "status": order.status,
        "total_amount": order.total_amount,
        "delivery_address": order.delivery_address,
        "eta_minutes": order.eta_minutes,
        "estimated_remaining_minutes": estimate_remaining_minutes(order.status, order.eta_minutes),
        "can_cancel": order.status in CANCELLABLE_STATUSES,
        "status_history": list(order.status_history or []),
        "created_at": order.created_at.isoformat(),
        "updated_at": order.updated_at.isoformat(),
        "items": [
            {
                "dish_id": item.dish_id,
                "name": item.dish_name,
                "unit_price": item.unit_price,
                "quantity": item.quantity,
                "line_total": item.unit_price * item.quantity,
            }
            for item in order.items
        ],
    }


def place_order(
    db: Session,
    user: User,
    confirmation_id: str,
    *,
    confirm_high_value: bool = False,
) -> dict[str, Any]:
    cart = _load_user_cart(db, user.id)
    if cart is None or not cart.items or cart.restaurant is None:
        raise InvalidOperationError(
            code="EMPTY_CART",
            message="Your cart is empty. Add items and call preview_order first.",
        )

    rest = cart.restaurant
    hash_items: list[tuple[str, int, int]] = []
    total_amount = 0
    max_prep = 0

    # Third line of defense: re-validate every item right before creating the order
    for item in cart.items:
        validate_dish_for_cart(user, item.dish, rest)
        hash_items.append((item.dish_id, item.quantity, item.dish.price))
        total_amount += item.dish.price * item.quantity
        max_prep = max(max_prep, item.dish.prep_minutes)

    cart_hash = compute_cart_hash(rest.id, hash_items)
    conf_id = (confirmation_id or "").strip()
    confirmation = db.get(OrderConfirmation, conf_id) if conf_id else None

    now = datetime.now(timezone.utc)
    validate_confirmation_for_order(
        confirmation,
        user_id=user.id,
        restaurant_id=rest.id,
        current_cart_hash=cart_hash,
        current_total=total_amount,
        confirm_high_value=confirm_high_value,
        now=now,
    )
    assert confirmation is not None  # guaranteed by validator above

    _, travel_minutes = compute_travel_metrics(user, rest)
    eta_minutes = max_prep + travel_minutes
    delivery_address = resolve_safe_delivery_address(user)
    order_id = f"ORD-{uuid.uuid4().hex[:8].upper()}"
    now_iso = now.isoformat()

    order = Order(
        id=order_id,
        user_id=user.id,
        restaurant_id=rest.id,
        status="PLACED",
        total_amount=total_amount,
        delivery_address=delivery_address,
        eta_minutes=eta_minutes,
        status_history=[{"status": "PLACED", "timestamp": now_iso}],
        created_at=now,
        updated_at=now,
    )
    order.items = [
        OrderItem(
            dish_id=item.dish_id,
            dish_name=item.dish.name,
            unit_price=item.dish.price,
            quantity=item.quantity,
        )
        for item in sorted(cart.items, key=lambda ci: ci.dish_id)
    ]

    # Single atomic transaction: mark confirmation used, create order, clear cart
    confirmation.used_at = now
    db.add(order)
    cart.items.clear()
    cart.restaurant_id = None
    db.commit()

    saved = db.scalar(
        select(Order)
        .options(selectinload(Order.restaurant), selectinload(Order.items))
        .where(Order.id == order_id)
    )
    assert saved is not None
    broadcaster.publish(user.id, build_status_event(saved, "PLACED", now_iso))
    return _serialize_order(saved)


def _get_user_order_or_404(db: Session, user: User, order_id: str) -> Order:
    oid = order_id.strip().upper()
    order = db.scalar(
        select(Order)
        .options(selectinload(Order.restaurant), selectinload(Order.items))
        .where(Order.id == oid)
    )
    # Same generic error for missing vs. another user's order prevents ID probing
    if order is None or order.user_id != user.id:
        raise ResourceNotFoundError(
            code="ORDER_NOT_FOUND",
            message=f"Order '{oid}' was not found.",
            details={"order_id": oid},
        )
    return order


def track_order(db: Session, user: User, order_id: str) -> dict[str, Any]:
    order = _get_user_order_or_404(db, user, order_id)
    events = advance_order_status(order)
    if events:
        db.commit()
        for evt in events:
            broadcaster.publish(user.id, evt)
    return _serialize_order(order)


def cancel_order(db: Session, user: User, order_id: str) -> dict[str, Any]:
    order = _get_user_order_or_404(db, user, order_id)
    now = datetime.now(timezone.utc)

    # Catch up simulator first so users cannot cancel an order already out for delivery
    events = advance_order_status(order, now=now)
    if events:
        db.commit()
        for evt in events:
            broadcaster.publish(user.id, evt)

    if order.status == "CANCELLED":
        raise InvalidOperationError(
            code="ORDER_ALREADY_CANCELLED",
            message=f"Order '{order.id}' is already cancelled.",
            details={"order_id": order.id, "status": order.status},
        )
    if order.status not in CANCELLABLE_STATUSES:
        raise InvalidOperationError(
            code="ORDER_NOT_CANCELLABLE",
            message=(
                f"Order '{order.id}' is already '{order.status}' and can no longer be cancelled."
            ),
            details={"order_id": order.id, "status": order.status},
        )

    now_iso = now.isoformat()
    order.status = "CANCELLED"
    order.status_history = list(order.status_history or []) + [
        {"status": "CANCELLED", "timestamp": now_iso}
    ]
    order.updated_at = now
    db.commit()

    broadcaster.publish(user.id, build_status_event(order, "CANCELLED", now_iso))
    return _serialize_order(order)


def list_orders(db: Session, user: User, *, limit: int = 10) -> list[dict[str, Any]]:
    clamped = max(1, min(limit, 50))
    orders = db.scalars(
        select(Order)
        .options(selectinload(Order.restaurant), selectinload(Order.items))
        .where(Order.user_id == user.id)
        .order_by(Order.created_at.desc())
        .limit(clamped)
    ).all()

    now = datetime.now(timezone.utc)
    to_publish: list[dict[str, Any]] = []
    for order in orders:
        to_publish.extend(advance_order_status(order, now=now))
    if to_publish:
        db.commit()
        for evt in to_publish:
            broadcaster.publish(user.id, evt)

    return [_serialize_order(o) for o in orders]