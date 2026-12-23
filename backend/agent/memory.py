from __future__ import annotations

from collections import Counter
from typing import Any
import uuid

from sqlalchemy import delete, select
from sqlalchemy.orm import Session, selectinload

from backend.commerce.guardrails import is_dish_safe_for_user
from backend.commerce.service import list_orders, view_cart
from backend.commerce.simulator import TERMINAL_STATUSES
from backend.db.models import ChatMessage, Dish, User

MAX_HISTORY_MESSAGES = 20


def ensure_session_id(session_id: str | None) -> str:
    """Return a clean session_id (<= 64 chars) or generate a new one."""
    cleaned = (session_id or "").strip()
    if not cleaned:
        return f"sess_{uuid.uuid4().hex[:16]}"
    return cleaned[:64]


def load_chat_history(
    db: Session,
    user_id: str,
    session_id: str,
    *,
    limit: int = MAX_HISTORY_MESSAGES,
) -> list[dict[str, Any]]:
    """Fetch the most recent messages for (user_id, session_id) in chronological order."""
    clamped = max(1, min(limit, 100))
    sid = ensure_session_id(session_id)

    # Order by id DESC (tie-safe even when two inserts share a timestamp on SQLite), then reverse
    rows = db.scalars(
        select(ChatMessage)
        .where(ChatMessage.user_id == user_id, ChatMessage.session_id == sid)
        .order_by(ChatMessage.id.desc())
        .limit(clamped)
    ).all()

    return [
        {
            "id": row.id,
            "session_id": row.session_id,
            "role": row.role,
            "content": row.content,
            "tool_calls": row.tool_calls or [],
            "created_at": row.created_at.isoformat(),
        }
        for row in reversed(rows)
    ]


def save_chat_message(
    db: Session,
    user_id: str,
    session_id: str,
    role: str,
    content: str,
    *,
    tool_calls: list[dict[str, Any]] | None = None,
) -> ChatMessage:
    """Persist one user or assistant message (plus optional tool traces) to Postgres/SQLite."""
    norm_role = role.strip().lower()
    if norm_role not in {"user", "assistant"}:
        raise ValueError(f"Unsupported chat message role: {role!r}")

    sid = ensure_session_id(session_id)
    msg = ChatMessage(
        user_id=user_id,
        session_id=sid,
        role=norm_role,
        content=content,
        tool_calls=tool_calls,
    )
    db.add(msg)
    db.commit()
    db.refresh(msg)
    return msg


def clear_chat_history(
    db: Session,
    user_id: str,
    session_id: str | None = None,
) -> int:
    """Delete chat messages strictly for the given user (optionally scoped to one session)."""
    stmt = delete(ChatMessage).where(ChatMessage.user_id == user_id)
    if session_id and session_id.strip():
        stmt = stmt.where(ChatMessage.session_id == session_id.strip()[:64])
    result = db.execute(stmt)
    db.commit()
    return int(result.rowcount or 0)


def build_cart_snapshot(db: Session, user: User) -> dict[str, Any]:
    """Wrap Phase 1's view_cart() with a compact text block for the agent's prompt."""
    cart = view_cart(db, user)
    if not cart["items"]:
        cart["summary_text"] = "Cart is currently empty."
        return cart

    lines = [
        f"Restaurant: {cart['restaurant_name']} ({cart['restaurant_id']}, "
        f"open={cart['restaurant_is_open']})",
        "Items:",
    ]
    for item in cart["items"]:
        safety_tag = "" if item["is_safe"] else f" [UNSAFE: {', '.join(item['unsafe_reasons'])}]"
        lines.append(
            f"- {item['quantity']}x {item['name']} (dish_id={item['dish_id']}, "
            f"₹{item['unit_price']} each, line ₹{item['line_total']}, "
            f"spice={item['spice_level']}/5){safety_tag}"
        )

    lines.append(
        f"Total: ₹{cart['total_amount']} | ETA: ~{cart['eta_minutes']} min | "
        f"Within budget (₹{cart['default_budget']}): {cart['within_budget']} | "
        f"High-value (> ₹2,000 gate): {cart['high_value_order']}"
    )
    cart["summary_text"] = "\n".join(lines)
    return cart


def _summarize_orders(
    db: Session,
    user: User,
    orders: list[dict[str, Any]],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Derive both active-order tracking context and G2 past-order preferences from one query."""
    active = [o for o in orders if o["status"] not in TERMINAL_STATUSES]
    non_cancelled = [o for o in orders if o["status"] != "CANCELLED"]

    # 1. Active orders summary (helps resolve "where is my order?" / "cancel it")
    if not active:
        active_snapshot: dict[str, Any] = {
            "count": 0,
            "orders": [],
            "summary_text": "No active orders right now.",
        }
    else:
        active_lines: list[str] = []
        for o in active[:5]:
            items_str = ", ".join(f"{i['quantity']}x {i['name']} ({i['dish_id']})" for i in o["items"])
            active_lines.append(
                f"- {o['order_id']} from {o['restaurant_name']} ({o['restaurant_id']}): "
                f"status={o['status']}, can_cancel={o['can_cancel']}, "
                f"total=₹{o['total_amount']}, remaining=~{o['estimated_remaining_minutes']} min | "
                f"items: {items_str}"
            )
        active_snapshot = {
            "count": len(active),
            "orders": active[:5],
            "summary_text": "\n".join(active_lines),
        }

    # 2. Past order preference memory ("my usual" / favorites)
    if not non_cancelled:
        return active_snapshot, {
            "total_orders": 0,
            "favorite_restaurants": [],
            "usual_dishes": [],
            "last_order": None,
            "summary_text": "No past orders yet.",
        }

    rest_counts: Counter[tuple[str, str]] = Counter()
    dish_stats: dict[str, dict[str, Any]] = {}

    for o in non_cancelled:
        rest_counts[(o["restaurant_id"], o["restaurant_name"])] += 1
        for item in o["items"]:
            did = item["dish_id"]
            if did not in dish_stats:
                dish_stats[did] = {
                    "dish_id": did,
                    "name": item["name"],
                    "restaurant_id": o["restaurant_id"],
                    "restaurant_name": o["restaurant_name"],
                    "times_ordered": 0,
                    "total_qty": 0,
                }
            dish_stats[did]["times_ordered"] += 1
            dish_stats[did]["total_qty"] += int(item["quantity"])

    # Batch-check live dish safety & restaurant open status against user's CURRENT profile
    dish_ids = list(dish_stats.keys())
    live_dishes: dict[str, Dish] = {}
    if dish_ids:
        rows = db.scalars(
            select(Dish)
            .options(selectinload(Dish.restaurant))
            .where(Dish.id.in_(dish_ids))
        ).all()
        live_dishes = {d.id: d for d in rows}

    usual_dishes: list[dict[str, Any]] = []
    for stat in dish_stats.values():
        live_dish = live_dishes.get(stat["dish_id"])
        if live_dish is not None and live_dish.restaurant is not None:
            is_safe, unsafe_reasons = is_dish_safe_for_user(user, live_dish)
            rest_open = bool(live_dish.restaurant.is_open)
            current_price = live_dish.price
        else:
            is_safe, unsafe_reasons = False, ["dish_unavailable"]
            rest_open = False
            current_price = None

        usual_dishes.append(
            {
                **stat,
                "current_price": current_price,
                "restaurant_is_open": rest_open,
                "safe_for_current_profile": is_safe,
                "unsafe_reasons": unsafe_reasons,
            }
        )

    usual_dishes.sort(key=lambda d: (-d["total_qty"], -d["times_ordered"], d["name"]))
    top_dishes = usual_dishes[:5]

    fav_restaurants = [
        {"restaurant_id": rid, "restaurant_name": rname, "orders": cnt}
        for (rid, rname), cnt in rest_counts.most_common(3)
    ]

    last = non_cancelled[0]
    last_items_str = ", ".join(f"{i['quantity']}x {i['name']} ({i['dish_id']})" for i in last["items"])

    pref_lines = [
        f"Completed/active non-cancelled orders: {len(non_cancelled)}",
        "Favorite restaurants: "
        + ", ".join(
            f"{r['restaurant_name']} ({r['restaurant_id']}, {r['orders']}x)" for r in fav_restaurants
        ),
        "Most ordered dishes:",
    ]
    for d in top_dishes:
        flags: list[str] = []
        if not d["safe_for_current_profile"]:
            flags.append(f"unsafe for current profile: {', '.join(d['unsafe_reasons'])}")
        if not d["restaurant_is_open"]:
            flags.append("restaurant closed")
        flag_text = f" [{' | '.join(flags)}]" if flags else ""
        price_text = f"₹{d['current_price']}" if d["current_price"] is not None else "unavailable"
        pref_lines.append(
            f"- {d['name']} (dish_id={d['dish_id']}, {d['restaurant_name']} / {d['restaurant_id']}, "
            f"ordered {d['times_ordered']}x / qty {d['total_qty']}, now {price_text}){flag_text}"
        )
    pref_lines.append(
        f"Most recent order: {last['order_id']} from {last['restaurant_name']} "
        f"({last['restaurant_id']}, ₹{last['total_amount']}, {last['status']}): {last_items_str}"
    )

    prefs_snapshot: dict[str, Any] = {
        "total_orders": len(non_cancelled),
        "favorite_restaurants": fav_restaurants,
        "usual_dishes": top_dishes,
        "last_order": {
            "order_id": last["order_id"],
            "restaurant_id": last["restaurant_id"],
            "restaurant_name": last["restaurant_name"],
            "status": last["status"],
            "total_amount": last["total_amount"],
            "items": last["items"],
            "created_at": last["created_at"],
        },
        "summary_text": "\n".join(pref_lines),
    }
    return active_snapshot, prefs_snapshot


def build_active_orders_snapshot(
    db: Session,
    user: User,
    *,
    orders: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    fetched = list_orders(db, user, limit=25) if orders is None else orders
    active_snapshot, _ = _summarize_orders(db, user, fetched)
    return active_snapshot


def build_preference_memory(
    db: Session,
    user: User,
    *,
    orders: list[dict[str, Any]] | None = None,
    max_orders: int = 25,
) -> dict[str, Any]:
    fetched = list_orders(db, user, limit=max_orders) if orders is None else orders
    _, prefs_snapshot = _summarize_orders(db, user, fetched)
    return prefs_snapshot


def build_agent_context(
    db: Session,
    user: User,
    session_id: str,
    *,
    history_limit: int = MAX_HISTORY_MESSAGES,
) -> dict[str, Any]:
    """Bundle history, cart, active orders, and G2 preferences in one pass for graph.py."""
    sid = ensure_session_id(session_id)
    history = load_chat_history(db, user.id, sid, limit=history_limit)
    cart = build_cart_snapshot(db, user)
    recent_orders = list_orders(db, user, limit=25)
    active_orders, preferences = _summarize_orders(db, user, recent_orders)
    return {
        "session_id": sid,
        "history": history,
        "cart": cart,
        "active_orders": active_orders,
        "preferences": preferences,
    }