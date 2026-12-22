from __future__ import annotations

import asyncio
import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from backend.auth.security import get_current_user
from backend.commerce.guardrails import GuardrailViolation
from backend.commerce.service import (
    InvalidOperationError,
    ResourceNotFoundError,
    add_to_cart,
    cancel_order,
    clear_cart,
    get_menu,
    list_orders,
    place_order,
    preview_order,
    search_restaurants,
    track_order,
    view_cart,
)
from backend.commerce.simulator import broadcaster
from backend.db.database import get_db
from backend.db.models import User

router = APIRouter(prefix="/api", tags=["commerce"])

_CONFLICT_CODES = frozenset(
    {
        "RESTAURANT_CLOSED",
        "DIFFERENT_RESTAURANT",
        "CONFIRMATION_ALREADY_USED",
        "CONFIRMATION_EXPIRED",
        "CONFIRMATION_CART_MISMATCH",
        "HIGH_VALUE_RECONFIRM_REQUIRED",
        "ORDER_NOT_CANCELLABLE",
        "ORDER_ALREADY_CANCELLED",
    }
)


def _to_http_exception(exc: GuardrailViolation | ResourceNotFoundError | InvalidOperationError) -> HTTPException:
    if isinstance(exc, ResourceNotFoundError):
        code = status.HTTP_404_NOT_FOUND
    elif exc.code in _CONFLICT_CODES:
        code = status.HTTP_409_CONFLICT
    else:
        code = status.HTTP_400_BAD_REQUEST
    return HTTPException(status_code=code, detail=exc.to_dict())


class AddToCartRequest(BaseModel):
    dish_id: str = Field(..., min_length=1, max_length=16)
    quantity: int = Field(default=1, ge=0, le=100)
    replace_cart: bool = False
    set_quantity: bool = False


class PlaceOrderRequest(BaseModel):
    confirmation_id: str = Field(..., min_length=1, max_length=64)
    confirm_high_value: bool = False


@router.get("/restaurants")
def api_search_restaurants(
    city: str | None = None,
    cuisine: str | None = None,
    query: str | None = None,
    max_price: int | None = Query(default=None, gt=0),
    min_rating: float | None = Query(default=None, ge=0, le=5),
    max_eta_minutes: int | None = Query(default=None, gt=0),
    spicy_only: bool = False,
    min_spice: int | None = Query(default=None, ge=0, le=5),
    max_spice: int | None = Query(default=None, ge=0, le=5),
    open_only: bool = False,
    limit: int = Query(default=20, ge=1, le=50),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    return search_restaurants(
        db,
        current_user,
        city=city,
        cuisine=cuisine,
        query=query,
        max_price=max_price,
        min_rating=min_rating,
        max_eta_minutes=max_eta_minutes,
        spicy_only=spicy_only,
        min_spice=min_spice,
        max_spice=max_spice,
        open_only=open_only,
        limit=limit,
    )


@router.get("/restaurants/{restaurant_id}/menu")
def api_get_menu(
    restaurant_id: str,
    query: str | None = None,
    max_price: int | None = Query(default=None, gt=0),
    min_spice: int | None = Query(default=None, ge=0, le=5),
    max_spice: int | None = Query(default=None, ge=0, le=5),
    safe_only: bool = True,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    try:
        return get_menu(
            db,
            current_user,
            restaurant_id,
            query=query,
            max_price=max_price,
            min_spice=min_spice,
            max_spice=max_spice,
            safe_only=safe_only,
        )
    except (GuardrailViolation, ResourceNotFoundError, InvalidOperationError) as exc:
        raise _to_http_exception(exc)


@router.get("/cart")
def api_view_cart(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    return view_cart(db, current_user)


@router.post("/cart/items")
def api_add_to_cart(
    payload: AddToCartRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    try:
        return add_to_cart(
            db,
            current_user,
            payload.dish_id,
            quantity=payload.quantity,
            replace_cart=payload.replace_cart,
            set_quantity=payload.set_quantity,
        )
    except (GuardrailViolation, ResourceNotFoundError, InvalidOperationError) as exc:
        raise _to_http_exception(exc)


@router.delete("/cart/items/{dish_id}")
def api_remove_cart_item(
    dish_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    try:
        return add_to_cart(db, current_user, dish_id, quantity=0)
    except (GuardrailViolation, ResourceNotFoundError, InvalidOperationError) as exc:
        raise _to_http_exception(exc)


@router.delete("/cart")
def api_clear_cart(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    return clear_cart(db, current_user)


@router.post("/orders/preview")
def api_preview_order(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    try:
        return preview_order(db, current_user)
    except (GuardrailViolation, ResourceNotFoundError, InvalidOperationError) as exc:
        raise _to_http_exception(exc)


@router.post("/orders", status_code=status.HTTP_201_CREATED)
def api_place_order(
    payload: PlaceOrderRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    try:
        return place_order(
            db,
            current_user,
            payload.confirmation_id,
            confirm_high_value=payload.confirm_high_value,
        )
    except (GuardrailViolation, ResourceNotFoundError, InvalidOperationError) as exc:
        raise _to_http_exception(exc)


@router.get("/orders")
def api_list_orders(
    limit: int = Query(default=10, ge=1, le=50),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    orders = list_orders(db, current_user, limit=limit)
    return {"count": len(orders), "orders": orders}


# Defined BEFORE /orders/{order_id} so FastAPI doesn't treat "stream" as an order_id
@router.get("/orders/stream")
async def api_stream_orders(
    request: Request,
    current_user: User = Depends(get_current_user),
) -> StreamingResponse:
    queue = broadcaster.subscribe(current_user.id)

    async def event_generator():
        try:
            yield ": connected\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"event: order_status\ndata: {json.dumps(event)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            broadcaster.unsubscribe(current_user.id, queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/orders/{order_id}")
def api_track_order(
    order_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    try:
        return track_order(db, current_user, order_id)
    except (GuardrailViolation, ResourceNotFoundError, InvalidOperationError) as exc:
        raise _to_http_exception(exc)


@router.post("/orders/{order_id}/cancel")
def api_cancel_order(
    order_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    try:
        return cancel_order(db, current_user, order_id)
    except (GuardrailViolation, ResourceNotFoundError, InvalidOperationError) as exc:
        raise _to_http_exception(exc)