from __future__ import annotations

import json
import logging
import os
import re
from typing import Annotated, Any, Awaitable, Callable, TypedDict
from urllib.parse import urlparse
import uuid

from langchain_core.messages import (
    AIMessage,
    AIMessageChunk,
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_mcp_adapters.client import MultiServerMCPClient
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages

from backend.config import get_settings

logger = logging.getLogger(__name__)

MAX_RECURSION_LIMIT = 18

EventEmitter = Callable[[str, dict[str, Any]], Awaitable[None]]
StateChangeHook = Callable[[str, Any], Awaitable[None]]


class AgentState(TypedDict):
    messages: Annotated[list[BaseMessage], add_messages]

_AFFIRMATIVE_RE = re.compile(
    r"\b(yes|yeah|yep|yup|confirm|confirmed|proceed|go\s+ahead|place\s+it|order\s+it|"
    r"haan|haa|ha|kar\s*do|kardo|kr\s*do|krdo|theek\s+hai|ok|okay|sure|definitely)\b",
    re.IGNORECASE,
)


def is_high_value_reconfirm_ready(history: list[dict[str, Any]]) -> bool:
    """Allow confirm_high_value=True only after an earlier > ₹2,000 preview AND
    a subsequent prior confirmation turn (or server HIGH_VALUE_RECONFIRM_REQUIRED block),
    with no cart edit or completed order since.
    """
    awaiting_second_confirm = False
    last_hv_preview_idx = -1

    for idx, msg in enumerate(history):
        role = str(msg.get("role", "")).lower()
        if role == "assistant":
            for tc in msg.get("tool_calls") or []:
                if not isinstance(tc, dict):
                    continue
                name = tc.get("name", "")
                if name == "add_to_cart" and not tc.get("is_error"):
                    last_hv_preview_idx = -1
                    awaiting_second_confirm = False
                elif name == "preview_order" and not tc.get("is_error"):
                    if "re-confirm required" in str(tc.get("summary", "")).lower():
                        last_hv_preview_idx = idx
                        awaiting_second_confirm = False
                elif name == "place_order" and not tc.get("is_error"):
                    last_hv_preview_idx = -1
                    awaiting_second_confirm = False
                elif (
                    name == "place_order"
                    and tc.get("error_code") == "HIGH_VALUE_RECONFIRM_REQUIRED"
                ):
                    awaiting_second_confirm = True
        elif role == "user" and last_hv_preview_idx >= 0 and idx > last_hv_preview_idx:
            if _AFFIRMATIVE_RE.search(str(msg.get("content", ""))):
                awaiting_second_confirm = True

    return awaiting_second_confirm

def resolve_mcp_url(request_base_url: str | None = None) -> str:
    """Resolve the Streamable HTTP /mcp URL for single-origin or remote deployments."""
    env_url = os.getenv("MCP_SERVER_URL", "").strip()
    if env_url:
        return env_url.rstrip("/")

    # Cloud hosts (Render/Railway/Cloud Run) inject PORT; loopback avoids public proxy hops
    env_port = os.getenv("PORT", "").strip()
    if env_port.isdigit():
        return f"http://127.0.0.1:{env_port}/mcp"

    if request_base_url:
        parsed = urlparse(request_base_url)
        if parsed.hostname in {"127.0.0.1", "localhost"} and parsed.netloc:
            return f"{parsed.scheme}://{parsed.netloc}/mcp"

    return "http://127.0.0.1:8000/mcp"


def _extract_text(content: Any) -> str:
    """Extract plain text from string or list-of-blocks message content (Gemini 2.5+)."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        if content.get("type") == "text":
            return str(content.get("text", ""))
        return ""
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text", "")))
        return "".join(parts)
    return str(content)


def _try_parse_json(text: str) -> Any:
    """Parse raw JSON or extract the first JSON object wrapped inside an MCP error string."""
    stripped = text.strip()
    if not stripped:
        return None
    try:
        return json.loads(stripped)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", stripped, flags=re.DOTALL)
        if match:
            try:
                return json.loads(match.group(0))
            except json.JSONDecodeError:
                return None
    return None


def _parse_tool_output(
    raw: Any,
    *,
    raised_error: bool = False,
) -> tuple[str, Any, bool, str | None]:
    """Normalize an MCP tool result or exception into (text, parsed, is_error, error_code)."""
    if isinstance(raw, (dict, list)) and not (
        isinstance(raw, list) and all(isinstance(x, dict) and "type" in x for x in raw)
    ):
        text = json.dumps(raw, ensure_ascii=False)
        parsed: Any = raw
    else:
        text = _extract_text(raw)
        parsed = _try_parse_json(text)

    is_error = raised_error
    error_code: str | None = None
    if isinstance(parsed, dict) and "error" in parsed and "message" in parsed:
        is_error = True
        error_code = str(parsed["error"])

    if raised_error and not error_code:
        error_code = "TOOL_ERROR"

    return text, parsed, is_error, error_code


def _compact_result_for_event(tool_name: str, parsed: Any) -> Any:
    """Keep SSE tool_end payloads crisp instead of shipping massive raw menus."""
    if not isinstance(parsed, dict):
        return parsed

    if tool_name == "search_restaurants" and isinstance(parsed.get("restaurants"), list):
        return {
            **parsed,
            "restaurants": parsed["restaurants"][:10],
            "truncated": len(parsed["restaurants"]) > 10,
        }
    if tool_name == "get_menu" and isinstance(parsed.get("dishes"), list):
        return {
            **parsed,
            "dishes": parsed["dishes"][:25],
            "truncated": len(parsed["dishes"]) > 25,
        }
    return parsed


def _summarize_tool_result(
    tool_name: str,
    parsed: Any,
    *,
    is_error: bool,
    error_code: str | None,
    raw_text: str,
) -> str:
    """Build a short human-readable summary for Phase 3's collapsible G1 tool cards."""
    if is_error:
        msg = (
            str(parsed.get("message", ""))
            if isinstance(parsed, dict)
            else raw_text.strip()[:180]
        )
        prefix = f"Blocked ({error_code})" if error_code else "Tool error"
        return f"{prefix}: {msg}" if msg else prefix

    if not isinstance(parsed, dict):
        return f"{tool_name} completed"

    if tool_name == "search_restaurants":
        return f"Found {parsed.get('count', 0)} matching restaurant(s) in {parsed.get('city', '')}".strip()
    if tool_name == "get_menu":
        hidden = parsed.get("hidden_unsafe_count", 0)
        suffix = f" ({hidden} unsafe hidden)" if hidden else ""
        return f"Loaded {parsed.get('dish_count', 0)} safe dish(es) from {parsed.get('restaurant_id', '')}{suffix}"
    if tool_name in {"add_to_cart", "view_cart"}:
        if parsed.get("item_count", 0) == 0:
            return parsed.get("message") or "Cart is empty"
        return parsed.get("message") or f"Cart: {parsed.get('item_count')} item(s), ₹{parsed.get('total_amount', 0)}"
    if tool_name == "preview_order":
        hv = " (> ₹2,000 re-confirm required)" if parsed.get("requires_high_value_confirmation") else ""
        return f"Preview ready: ₹{parsed.get('total_amount', 0)} ({parsed.get('confirmation_id', '')}){hv}"
    if tool_name == "place_order":
        return f"Order {parsed.get('order_id', '')} placed (₹{parsed.get('total_amount', 0)})"
    if tool_name == "track_order":
        return f"Order {parsed.get('order_id', '')} is {parsed.get('status', '')}"
    if tool_name == "cancel_order":
        return f"Order {parsed.get('order_id', '')} cancelled"
    return f"{tool_name} completed"


def build_history_messages(history: list[dict[str, Any]]) -> list[BaseMessage]:
    """Convert persisted chat_messages rows into LangChain message objects."""
    messages: list[BaseMessage] = []
    for row in history:
        role = str(row.get("role", "")).lower()
        content = str(row.get("content", ""))
        if not content:
            continue
        if role == "user":
            messages.append(HumanMessage(content=content))
        elif role == "assistant":
            messages.append(AIMessage(content=content))
    return messages


async def load_user_mcp_tools(mcp_url: str, bearer_token: str) -> list[Any]:
    """Load the 8 MCP tools over Streamable HTTP authenticated as the current user."""
    client = MultiServerMCPClient(
        {
            "twiggy": {
                "transport": "streamable_http",
                "url": mcp_url,
                "headers": {"Authorization": f"Bearer {bearer_token}"},
            }
        }
    )
    return await client.get_tools()


def build_agent_graph(
    llm: Any,
    tools: list[Any],
    system_prompt: str,
    emit: EventEmitter,
    *,
    on_state_change: StateChangeHook | None = None,
    tool_trace: list[dict[str, Any]] | None = None,
    assistant_segments: list[str] | None = None,
    high_value_reconfirm_ready: bool = False,
):
    """Compile an explicit 2-node StateGraph (agent <-> tools) with live SSE emission."""
    llm_with_tools = llm.bind_tools(tools)
    tool_map: dict[str, Any] = {tool.name: tool for tool in tools}
    valid_names = ", ".join(sorted(tool_map.keys()))
    allow_hv_now = high_value_reconfirm_ready

    async def call_agent(state: AgentState) -> dict[str, Any]:
        prompt_messages: list[BaseMessage] = [SystemMessage(content=system_prompt)] + list(
            state["messages"]
        )
        full_msg: AIMessageChunk | None = None
        turn_parts: list[str] = []
        wrote_separator = False

        async for chunk in llm_with_tools.astream(prompt_messages):
            delta = _extract_text(getattr(chunk, "content", None))
            if delta:
                # Separate consecutive text blocks generated before and after a tool call
                if not wrote_separator and assistant_segments:
                    await emit("token", {"text": "\n\n"})
                    wrote_separator = True
                turn_parts.append(delta)
                await emit("token", {"text": delta})
            full_msg = chunk if full_msg is None else full_msg + chunk

        turn_text = "".join(turn_parts).strip()
        if turn_text and assistant_segments is not None:
            assistant_segments.append(turn_text)

        if full_msg is None:
            return {"messages": [AIMessage(content="")]}
        return {"messages": [full_msg]}

    def should_continue(state: AgentState) -> str:
        last_msg = state["messages"][-1] if state["messages"] else None
        if isinstance(last_msg, AIMessage) and getattr(last_msg, "tool_calls", None):
            return "tools"
        return END

    async def call_tools(state: AgentState) -> dict[str, Any]:
        nonlocal allow_hv_now
        last_msg = state["messages"][-1]
        tool_calls = getattr(last_msg, "tool_calls", None) or []
        results: list[ToolMessage] = []

        for tc in tool_calls:
            tc_id = str(tc.get("id") or f"call_{uuid.uuid4().hex[:10]}")
            tc_name = str(tc.get("name") or "")
            tc_args = tc.get("args") if isinstance(tc.get("args"), dict) else {}

            if (
                tc_name == "place_order"
                and not allow_hv_now
                and tc_args.get("confirm_high_value")
            ):
                logger.info(
                    "Clamping confirm_high_value=False on %s until second confirmation turn",
                    tc_id,
                )
                tc_args["confirm_high_value"] = False

            await emit("tool_start", {"id": tc_id, "name": tc_name, "args": tc_args})

            tool = tool_map.get(tc_name)
            if tool is None:
                err_payload = {
                    "error": "UNKNOWN_TOOL",
                    "message": f"Unknown tool '{tc_name}'. Valid tools: {valid_names}.",
                }
                raw_text = json.dumps(err_payload)
                parsed: Any = err_payload
                is_error = True
                error_code: str | None = "UNKNOWN_TOOL"
            else:
                try:
                    raw_out = await tool.ainvoke(tc_args)
                    raw_text, parsed, is_error, error_code = _parse_tool_output(
                        raw_out, raised_error=False
                    )
                except Exception as exc:
                    raw_text, parsed, is_error, error_code = _parse_tool_output(
                        str(exc), raised_error=True
                    )

            summary = _summarize_tool_result(
                tc_name,
                parsed,
                is_error=is_error,
                error_code=error_code,
                raw_text=raw_text,
            )

            trace_entry = {
                "id": tc_id,
                "name": tc_name,
                "args": tc_args,
                "is_error": is_error,
                "error_code": error_code,
                "summary": summary,
            }
            if tool_trace is not None:
                tool_trace.append(trace_entry)

            await emit(
                "tool_end",
                {
                    **trace_entry,
                    "result": _compact_result_for_event(tc_name, parsed),
                },
            )
            if not is_error:
                if tc_name in {"add_to_cart", "place_order"}:
                    allow_hv_now = False
                elif (
                    tc_name == "preview_order"
                    and isinstance(parsed, dict)
                    and parsed.get("requires_high_value_confirmation")
                ):
                    allow_hv_now = False

            if not is_error and on_state_change is not None and tc_name in {
                "add_to_cart",
                "place_order",
                "cancel_order",
            }:
                await on_state_change(tc_name, parsed)

            msg_content = raw_text or json.dumps({"status": "ok"})
            results.append(
                ToolMessage(
                    content=msg_content,
                    tool_call_id=tc_id,
                    name=tc_name,
                    status="error" if is_error else "success",
                )
            )

        return {"messages": results}

    graph = StateGraph(AgentState)
    graph.add_node("agent", call_agent)
    graph.add_node("tools", call_tools)
    graph.add_edge(START, "agent")
    graph.add_conditional_edges("agent", should_continue, {"tools": "tools", END: END})
    graph.add_edge("tools", "agent")
    return graph.compile()


async def run_genie_turn(
    *,
    mcp_url: str,
    bearer_token: str,
    system_prompt: str,
    history: list[dict[str, Any]],
    user_message: str,
    emit: EventEmitter,
    on_state_change: StateChangeHook | None = None,
) -> dict[str, Any]:
    """Execute one Genie turn end-to-end against /mcp and Gemini."""
    settings = get_settings()
    if not settings.gemini_api_key:
        raise RuntimeError("GEMINI_API_KEY is not configured in the server environment.")

    llm = ChatGoogleGenerativeAI(
        model=settings.gemini_model,
        google_api_key=settings.gemini_api_key,
    )
    tools = await load_user_mcp_tools(mcp_url, bearer_token)

    tool_trace: list[dict[str, Any]] = []
    assistant_segments: list[str] = []
    hv_ready = is_high_value_reconfirm_ready(history)
    compiled = build_agent_graph(
        llm,
        tools,
        system_prompt,
        emit,
        on_state_change=on_state_change,
        tool_trace=tool_trace,
        assistant_segments=assistant_segments,
        high_value_reconfirm_ready=hv_ready,
    )

    lc_messages: list[BaseMessage] = build_history_messages(history)
    lc_messages.append(HumanMessage(content=user_message))

    await compiled.ainvoke(
        {"messages": lc_messages},
        config={"recursion_limit": MAX_RECURSION_LIMIT},
    )

    final_text = "\n\n".join(assistant_segments).strip()
    if not final_text:
        final_text = "I processed your request, though I didn't generate a follow-up message. What would you like to do next?"
        await emit("token", {"text": final_text})

    return {"text": final_text, "tool_calls": tool_trace}