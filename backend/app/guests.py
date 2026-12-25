"""The player is always selected by the session cookie, never by caller-supplied IDs."""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Request, Response
from pydantic import UUID4, BaseModel
from sqlalchemy import text

from app.config import ApiSettings
from app.errors import ApiError, ErrorBody
from app.lobby import close_for_logout, release_inactive
from app.resources import Resources
from app.sessions import IDLE_SECONDS, POLICY, SESSION_SECONDS, GuestInput, GuestSessions, Session, audit

COOKIE_PATH = "/api/v1"


class GuestProfile(BaseModel):
    id: UUID
    kind: Literal["guest"] = "guest"
    handle: str
    avatarKey: Literal["guest"] = "guest"
    expiresAt: datetime


class Identity(BaseModel):
    user: GuestProfile
    sessionExpiresAt: datetime
    idleExpiresAt: datetime
    policyVersion: str
    rulesetVersion: int
    capabilities: list[Literal["solo", "privateLobby"]]
    csrfToken: str


class Activity(BaseModel):
    kind: Literal["idle", "room", "ticket", "match"]
    id: UUID | None = None


def check_input(request: Request) -> None:
    if request.query_params or (request.url.path != "/api/v1/auth/guest"
                                and request.headers.get("content-length", "0") != "0"):
        raise ApiError(422, "INVALID_REQUEST", "Unexpected request fields.")


def routes(settings: ApiSettings, rules_version: int) -> APIRouter:
    service = GuestSessions(settings, rules_version)
    router = APIRouter(prefix="/api/v1", tags=["Guests"], dependencies=[Depends(check_input)],
                       responses={status: {"model": ErrorBody}
                                  for status in (401, 403, 404, 409, 413, 422, 429, 500, 503)})

    def identity(session: Session) -> Identity:
        return Identity(user=GuestProfile(id=session.user_id, handle=session.handle,
                                          expiresAt=session.guest_expiry),
                        sessionExpiresAt=session.expiry, idleExpiresAt=session.idle_expiry,
                        policyVersion=POLICY, rulesetVersion=rules_version,
                        capabilities=["solo", "privateLobby"] if settings.enable_lobbies else ["solo"],
                        csrfToken=session.csrf)

    @router.post("/auth/guest", status_code=201)
    def create_guest(request: Request, response: Response, body: GuestInput,
                     idempotency_key: Annotated[UUID4, Header()]) -> Identity:
        resources: Resources = request.app.state.resources
        if len(request.headers.getlist("idempotency-key")) != 1:
            raise ApiError(422, "INVALID_REQUEST", "One request key is required.")
        service.limit(resources, request)
        with resources.db.begin() as db:
            session, token = service.create(db, request, body, idempotency_key)
        if token:
            response.set_cookie(service.cookie, token, max_age=SESSION_SECONDS, path=COOKIE_PATH,
                                httponly=True, samesite="lax")
        return identity(session)

    @router.get("/me")
    def me(request: Request) -> Identity:
        resources: Resources = request.app.state.resources
        with resources.db.connect() as db:
            return identity(service.authenticate(db, request))

    @router.get("/activity")
    def activity(request: Request) -> Activity:
        resources: Resources = request.app.state.resources
        with resources.db.begin() as db:
            session = service.authenticate(db, request)
            release_inactive(db, session.user_id)
            row = db.execute(text("""
                SELECT room_id, ticket_id, match_id FROM fitduel.activities WHERE user_id=:uid
            """), {"uid": session.user_id}).one_or_none()
            if not row:
                return Activity(kind="idle")
            if row.room_id:
                return Activity(kind="room", id=row.room_id)
            if row.ticket_id:
                return Activity(kind="ticket", id=row.ticket_id)
            return Activity(kind="match", id=row.match_id)

    @router.post("/auth/touch")
    def touch(request: Request, x_csrf_token: Annotated[str | None, Header()] = None) -> Identity:
        """Renew idle time on real interaction. Absolute expiry stays fixed."""
        resources: Resources = request.app.state.resources
        with resources.db.begin() as db:
            session = service.authenticate(db, request)
            idle = db.scalar(text("""
                UPDATE fitduel.sessions SET last_seen_at=now() WHERE id=:sid
                RETURNING LEAST(expires_at, last_seen_at + make_interval(secs => :idle))
            """), {"sid": session.session_id, "idle": IDLE_SECONDS})
            result = identity(session)
            result.idleExpiresAt = min(idle, session.guest_expiry)
            return result

    @router.post("/auth/logout", status_code=204)
    def logout(request: Request, x_csrf_token: Annotated[str | None, Header()] = None) -> Response:
        resources: Resources = request.app.state.resources
        with resources.db.begin() as db:
            session = service.authenticate(db, request)
            db.execute(text("UPDATE fitduel.sessions SET revoked_at=now() WHERE id=:sid"),
                       {"sid": session.session_id})
            close_for_logout(db, session.user_id)
            audit(db, session, request, "guest.logout")
        response = Response(status_code=204)
        response.delete_cookie(service.cookie, path=COOKIE_PATH, httponly=True, samesite="lax")
        return response

    return router
