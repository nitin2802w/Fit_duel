from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from app.config import ApiSettings
from app.errors import install_errors
from app.guests import routes
from app.resources import Resources, connect
from app.rooms import routes as room_routes
from app.seed import fixture


def checks(resources: Resources, release: str, engine: str, model: str) -> dict[str, bool]:
    result = {"postgres": False, "redis": False, "worker": False}
    try:
        with resources.db.connect() as conn:
            result["postgres"] = conn.scalar(text("""
                SELECT 1 FROM fitduel.rulesets
                WHERE exercise='pushup' AND version=1 AND engine_hash=:engine AND model_hash=:model
                  AND to_regclass('fitduel.sessions') IS NOT NULL
                  AND to_regclass('fitduel.activities') IS NOT NULL
                  AND to_regclass('fitduel.rooms') IS NOT NULL
                  AND to_regclass('fitduel.players') IS NOT NULL
            """), {"engine": engine, "model": model}) == 1
    except SQLAlchemyError:
        pass
    try:
        result["redis"] = bool(resources.cache.ping())
        result["worker"] = resources.cache.get(resources.heartbeat) == release
    except RedisError:
        pass
    return result


def create_app(settings: ApiSettings) -> FastAPI:
    rules = fixture()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        with connect(settings) as resources:
            app.state.resources = resources
            yield

    app = FastAPI(title="FitDuel", version="1.0.0", lifespan=lifespan,
                  docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)
    install_errors(app, settings.public_origin)
    app.include_router(routes(settings, rules["version"]))
    app.include_router(room_routes(settings, rules["id"], rules["version"]))

    @app.get("/api/v1/health/live")
    def live() -> dict[str, str]:
        return {"status": "alive"}

    @app.get("/api/v1/health/ready")
    def ready(request: Request) -> JSONResponse:
        state = checks(request.app.state.resources, settings.release_sha, rules["engine"], rules["model"])
        ok = all(state.values())
        return JSONResponse({"status": "ready" if ok else "unavailable", "checks": state},
                            status_code=200 if ok else 503, headers={"Cache-Control": "no-store"})

    @app.get("/api/v1/status")
    def status() -> dict[str, str | int | bool]:
        return {"service": "fitduel", "release": settings.release_sha, "region": settings.region,
                "rulesetVersion": rules["version"], "rulesetId": str(rules["id"]),
                "privateLobby": settings.enable_lobbies, "engineHash": rules["engine"],
                "modelHash": rules["model"], "multiplayer": False}

    return app


if __name__ == "__main__":
    settings = ApiSettings()
    uvicorn.run(create_app(settings), host="0.0.0.0", port=8000, access_log=False,
                log_level=settings.log_level.lower())
