from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import logging
from typing import Any

from sqlalchemy import select

from backend.commerce.guardrails import _ensure_utc
from backend.config import get_settings
from backend.db.database import SessionLocal
from backend.db.models import Order

logger = logging.getLogger(__name__)

ORDER_LIFECYCLE: tuple[str, ...] = (
    "PLACED",
    "ACCEPTED",
    "PREPARING",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
)

TERMINAL_STATUSES: frozenset[str] = frozenset({"DELIVERED", "CANCELLED"})
CANCELLABLE_STATUSES: frozenset[str] = frozenset({"PLACED", "ACCEPTED", "PREPARING"})


class OrderEventBroadcaster:
    """In-memory per-user pub/sub hub for live order status SSE updates."""

    def __init__(self) -> None:
        self._subscribers: dict[str, set[asyncio.Queue[dict[str, Any]]]] = {}
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def subscribe(self, user_id: str) -> asyncio.Queue[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=50)
        self._subscribers.setdefault(user_id, set()).add(queue)
        return queue

    def unsubscribe(self, user_id: str, queue: asyncio.Queue[dict[str, Any]]) -> None:
        queues = self._subscribers.get(user_id)
        if not queues:
            return
        queues.discard(queue)
        if not queues:
            del self._subscribers[user_id]

    def _enqueue(self, user_id: str, event: dict[str, Any]) -> None:
        for queue in list(self._subscribers.get(user_id, ())):
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                pass

    def publish(self, user_id: str, event: dict[str, Any]) -> None:
        if not self._subscribers.get(user_id):
            return
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None

        if running_loop is not None and running_loop is self._loop:
            self._enqueue(user_id, event)
        elif self._loop is not None and self._loop.is_running():
            # Sync FastAPI routes run in worker threads; hop back onto the main loop safely
            self._loop.call_soon_threadsafe(self._enqueue, user_id, event)


broadcaster = OrderEventBroadcaster()


def estimate_remaining_minutes(status: str, total_eta_minutes: int) -> int:
    if status in TERMINAL_STATUSES:
        return 0
    if status not in ORDER_LIFECYCLE:
        return total_eta_minutes
    idx = ORDER_LIFECYCLE.index(status)
    fraction_left = (len(ORDER_LIFECYCLE) - 1 - idx) / (len(ORDER_LIFECYCLE) - 1)
    return max(1, round(total_eta_minutes * fraction_left))


def build_status_event(order: Order, status: str, timestamp_iso: str) -> dict[str, Any]:
    return {
        "order_id": order.id,
        "restaurant_id": order.restaurant_id,
        "status": status,
        "timestamp": timestamp_iso,
        "eta_minutes": order.eta_minutes,
        "estimated_remaining_minutes": estimate_remaining_minutes(status, order.eta_minutes),
    }


def advance_order_status(
    order: Order,
    now: datetime | None = None,
    step_seconds: int | None = None,
) -> list[dict[str, Any]]:
    """Advance an order based on elapsed time since created_at.

    Returns newly entered transition events (empty list if status did not change).
    """
    if order.status in TERMINAL_STATUSES or order.status not in ORDER_LIFECYCLE:
        return []

    step = get_settings().order_step_seconds if step_seconds is None else step_seconds
    if step <= 0:
        return []

    created = _ensure_utc(order.created_at)
    current_now = _ensure_utc(now or datetime.now(timezone.utc))
    elapsed_seconds = max(0.0, (current_now - created).total_seconds())

    current_idx = ORDER_LIFECYCLE.index(order.status)
    target_idx = min(len(ORDER_LIFECYCLE) - 1, int(elapsed_seconds // step))
    if target_idx <= current_idx:
        return []

    # Copy into a brand-new list so SQLAlchemy detects the JSON column change
    history = list(order.status_history or [])
    events: list[dict[str, Any]] = []

    for next_idx in range(current_idx + 1, target_idx + 1):
        next_status = ORDER_LIFECYCLE[next_idx]
        step_time = (created + timedelta(seconds=next_idx * step)).isoformat()
        history.append({"status": next_status, "timestamp": step_time})
        events.append(build_status_event(order, next_status, step_time))

    order.status = ORDER_LIFECYCLE[target_idx]
    order.status_history = history
    order.updated_at = current_now
    return events


def advance_all_active_orders_sync() -> list[tuple[str, dict[str, Any]]]:
    """Scan active orders in DB and persist any elapsed transitions."""
    to_publish: list[tuple[str, dict[str, Any]]] = []
    now = datetime.now(timezone.utc)

    with SessionLocal() as db:
        active_orders = db.scalars(
            select(Order).where(Order.status.notin_(list(TERMINAL_STATUSES)))
        ).all()
        for order in active_orders:
            events = advance_order_status(order, now=now)
            for evt in events:
                to_publish.append((order.user_id, evt))
        if to_publish:
            db.commit()

    return to_publish


async def run_simulator_loop(stop_event: asyncio.Event, poll_seconds: float = 3.0) -> None:
    """Background task started in FastAPI lifespan to push transitions proactively."""
    broadcaster.bind_loop(asyncio.get_running_loop())
    logger.info("Order simulator loop started (poll=%.1fs)", poll_seconds)

    while not stop_event.is_set():
        try:
            transitions = await asyncio.to_thread(advance_all_active_orders_sync)
            for user_id, evt in transitions:
                broadcaster.publish(user_id, evt)
        except Exception as exc:
            logger.warning("Order simulator tick failed: %s", exc)

        try:
            await asyncio.wait_for(stop_event.wait(), timeout=poll_seconds)
        except asyncio.TimeoutError:
            continue

    logger.info("Order simulator loop stopped")