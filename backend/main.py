from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from backend.auth.routes import router as auth_router
from backend.commerce.routes import router as commerce_router
from backend.agent.routes import router as agent_router
from backend.commerce.simulator import run_simulator_loop
from backend.config import get_settings
from backend.db.database import Base, engine
from backend.mcp_server.server import MCPAuthMiddleware, get_mcp_app, mcp

logging.basicConfig(level=logging.INFO)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Ensure schema exists (idempotent; tables are already seeded in Supabase)
    Base.metadata.create_all(bind=engine)

    stop_event = asyncio.Event()
    sim_task = asyncio.create_task(run_simulator_loop(stop_event))
    try:
        # FastMCP's session_manager must run inside the parent FastAPI lifespan
        async with mcp.session_manager.run():
            yield
    finally:
        stop_event.set()
        sim_task.cancel()
        try:
            await sim_task
        except asyncio.CancelledError:
            pass


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="Twiggy Genie API",
        description="Commerce API, remote Streamable HTTP MCP server, and Genie ordering agent.",
        version="0.2.0",
        lifespan=lifespan,
    )

    # IMPORTANT: Starlette runs middleware LIFO (last added = outermost).
    # Adding MCPAuthMiddleware first and CORSMiddleware second guarantees CORS
    # headers are attached even on OPTIONS preflights and 401 auth rejections.
    app.add_middleware(MCPAuthMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Mcp-Session-Id"],
    )

    @app.get("/health", tags=["system"])
    def health() -> dict[str, str]:
        return {
            "status": "ok",
            "env": settings.app_env,
            "model": settings.gemini_model,
        }

    app.include_router(auth_router)
    app.include_router(commerce_router)
    app.include_router(agent_router)

    # Call get_mcp_app() before lifespan starts so mcp.session_manager is initialized
    mcp_app = get_mcp_app()
    app.mount("/mcp", mcp_app)


    # Phase 3 will serve the compiled React bundle from frontend/dist

    return app


app = create_app()