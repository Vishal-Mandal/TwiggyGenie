from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.agent.graph import resolve_mcp_url, run_genie_turn
from backend.agent.memory import (
    build_agent_context,
    clear_chat_history,
    ensure_session_id,
    load_chat_history,
    save_chat_message,
)
from backend.agent.prompts import build_system_prompt
from backend.auth.security import get_current_user, get_user_from_token
from backend.commerce.service import view_cart
from backend.config import get_settings
from backend.db.database import SessionLocal, get_db
from backend.db.models import ChatMessage, User

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/chat", tags=["chat"])


class ChatStreamRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=2000)
    session_id: str | None = Field(default=None, max_length=64)


def _format_sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _extract_bearer_token(request: Request) -> str:
    auth_value = request.headers.get("authorization", "").strip()
    if not auth_value.lower().startswith("bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Bearer token in Authorization header.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    token = auth_value[7:].strip()
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Empty Bearer token in Authorization header.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return token


def _authenticate_token_sync(token: str) -> str:
    with SessionLocal() as db:
        user = get_user_from_token(token, db)
        return user.id


def _prepare_turn_sync(
    user_id: str,
    session_id: str,
    user_message: str,
) -> dict[str, Any]:
    """Load context BEFORE saving the new message (avoids duplicate prompt turns)."""
    with SessionLocal() as db:
        user = db.get(User, user_id)
        if user is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authenticated user account was not found.",
            )
        ctx = build_agent_context(db, user, session_id)
        system_prompt = build_system_prompt(
            user,
            cart_summary=ctx["cart"]["summary_text"],
            preferences_summary=ctx["preferences"]["summary_text"],
            active_orders_summary=ctx["active_orders"]["summary_text"],
        )
        save_chat_message(db, user.id, ctx["session_id"], "user", user_message)
        return {
            "session_id": ctx["session_id"],
            "history": ctx["history"],
            "system_prompt": system_prompt,
        }


def _save_assistant_sync(
    user_id: str,
    session_id: str,
    text: str,
    tool_calls: list[dict[str, Any]],
) -> int:
    with SessionLocal() as db:
        msg = save_chat_message(
            db,
            user_id,
            session_id,
            "assistant",
            text,
            tool_calls=tool_calls,
        )
        return msg.id


def _fetch_cart_sync(user_id: str) -> dict[str, Any]:
    with SessionLocal() as db:
        user = db.get(User, user_id)
        if user is None:
            return {}
        return view_cart(db, user)


def _friendly_error_message(exc: Exception) -> tuple[str, str]:
    raw = str(exc)
    lowered = raw.lower()
    if "429" in raw or "resource_exhausted" in lowered or "quota" in lowered:
        return (
            "RATE_LIMIT",
            "Gemini rate limit reached. Please wait a few seconds and try again.",
        )
    if "api_key" in lowered or "unauthorized" in lowered or "401" in raw:
        return (
            "AUTH_ERROR",
            "Model or MCP authentication failed. Please check your session and try again.",
        )
    return (
        "AGENT_ERROR",
        "Something went wrong while running Genie. Please try again.",
    )


@router.post("/stream")
async def api_chat_stream(
    payload: ChatStreamRequest,
    request: Request,
) -> StreamingResponse:
    token = _extract_bearer_token(request)
    user_id = await asyncio.to_thread(_authenticate_token_sync, token)

    clean_message = payload.message.strip()
    if not clean_message:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Message cannot be empty.",
        )

    settings = get_settings()
    if not settings.gemini_api_key:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="GEMINI_API_KEY is not configured on the server.",
        )

    requested_sid = ensure_session_id(payload.session_id)
    mcp_url = resolve_mcp_url(str(request.base_url))

    # Release DB connection immediately after prep so LLM streaming never holds a pool slot
    prepared = await asyncio.to_thread(
        _prepare_turn_sync,
        user_id,
        requested_sid,
        clean_message,
    )
    session_id = prepared["session_id"]

    queue: asyncio.Queue[tuple[str, dict[str, Any]] | None] = asyncio.Queue()

    async def emit(event: str, data: dict[str, Any]) -> None:
        await queue.put((event, data))

    async def on_state_change(tool_name: str, parsed: Any) -> None:
        if tool_name == "add_to_cart":
            if isinstance(parsed, dict) and "items" in parsed:
                await emit("cart_update", {"cart": parsed})
            else:
                cart = await asyncio.to_thread(_fetch_cart_sync, user_id)
                await emit("cart_update", {"cart": cart})
        elif tool_name == "place_order":
            cart = await asyncio.to_thread(_fetch_cart_sync, user_id)
            await emit("cart_update", {"cart": cart})
            if isinstance(parsed, dict) and parsed.get("order_id"):
                await emit(
                    "order_update",
                    {
                        "order_id": parsed["order_id"],
                        "status": parsed.get("status", "PLACED"),
                        "order": parsed,
                    },
                )
        elif tool_name == "cancel_order":
            if isinstance(parsed, dict) and parsed.get("order_id"):
                await emit(
                    "order_update",
                    {
                        "order_id": parsed["order_id"],
                        "status": parsed.get("status", "CANCELLED"),
                        "order": parsed,
                    },
                )

    async def producer() -> None:
        try:
            result = await run_genie_turn(
                mcp_url=mcp_url,
                bearer_token=token,
                system_prompt=prepared["system_prompt"],
                history=prepared["history"],
                user_message=clean_message,
                emit=emit,
                on_state_change=on_state_change,
            )
            msg_id = await asyncio.to_thread(
                _save_assistant_sync,
                user_id,
                session_id,
                result["text"],
                result["tool_calls"],
            )
            await emit(
                "done",
                {
                    "session_id": session_id,
                    "message_id": msg_id,
                    "text": result["text"],
                    "tool_calls": result["tool_calls"],
                },
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.exception("Genie chat turn failed for user=%s session=%s", user_id, session_id)
            code, message = _friendly_error_message(exc)
            await emit("error", {"error": code, "message": message})
        finally:
            await queue.put(None)

    async def event_generator():
        task = asyncio.create_task(producer())
        try:
            yield _format_sse("meta", {"session_id": session_id})
            while True:
                if await request.is_disconnected():
                    break
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if item is None:
                    break
                evt_name, evt_data = item
                yield _format_sse(evt_name, evt_data)
        finally:
            if not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


@router.get("/history")
def api_get_chat_history(
    session_id: str | None = Query(default=None, max_length=64),
    limit: int = Query(default=30, ge=1, le=100),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    target_sid = session_id.strip() if session_id and session_id.strip() else None
    if not target_sid:
        latest = db.scalar(
            select(ChatMessage.session_id)
            .where(ChatMessage.user_id == current_user.id)
            .order_by(ChatMessage.id.desc())
            .limit(1)
        )
        if not latest:
            return {"session_id": None, "count": 0, "messages": []}
        target_sid = latest

    messages = load_chat_history(db, current_user.id, target_sid, limit=limit)
    return {"session_id": target_sid, "count": len(messages), "messages": messages}


@router.delete("/history")
def api_clear_chat_history(
    session_id: str | None = Query(default=None, max_length=64),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    deleted = clear_chat_history(db, current_user.id, session_id=session_id)
    return {
        "deleted": deleted,
        "session_id": session_id.strip() if session_id and session_id.strip() else None,
    }