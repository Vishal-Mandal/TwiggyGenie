from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from backend.agent.routes import router as agent_router
from backend.auth.routes import router as auth_router
from backend.commerce.routes import router as commerce_router
from backend.commerce.simulator import run_simulator_loop
from backend.config import get_settings
from backend.db.database import Base, engine
from backend.mcp_server.server import MCPAuthMiddleware, get_mcp_app, mcp

logging.basicConfig(level=logging.INFO)

FRONTEND_DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"
RESERVED_PATHS = ("api", "mcp", "health", "docs", "redoc", "openapi.json")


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

    # Starlette runs middleware LIFO (last added = outermost).
    # Adding MCPAuthMiddleware first and CORSMiddleware second attaches CORS
    # headers even on OPTIONS preflights and 401 auth rejections.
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

    # Serve the compiled React/Vite bundle single-origin in production
    index_file = FRONTEND_DIST / "index.html"
    if FRONTEND_DIST.is_dir() and index_file.is_file():
        dist_root = FRONTEND_DIST.resolve()
        assets_dir = dist_root / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

        @app.get("/{full_path:path}", include_in_schema=False)
        def serve_spa(full_path: str):
            if full_path in RESERVED_PATHS or full_path.startswith(("api/", "mcp/")):
                raise HTTPException(status_code=404, detail="Not found")
            if full_path:
                candidate = (dist_root / full_path).resolve()
                if candidate.is_file() and candidate.is_relative_to(dist_root):
                    return FileResponse(candidate)
            return FileResponse(dist_root / "index.html")

    return app


app = create_app()