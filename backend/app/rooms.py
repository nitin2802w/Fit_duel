"""Two authenticated guest sessions can reserve one private, unrated preparation lobby."""

import hmac
import secrets
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Header, Request, Response
from pydantic import UUID4, BaseModel, ConfigDict
from sqlalchemy import Connection, text
from sqlalchemy.exc import IntegrityError

from app.config import ApiSettings
from app.errors import ApiError, ErrorBody
from app.lobby import lock_users, release_inactive
from app.resources import Resources
from app.sessions import GuestSessions, Session

ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
Key = Annotated[UUID4, Header()]


class CreateRoom(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    rulesetId: str
    region: str


class JoinRoom(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    code: str


class Participant(BaseModel):
    seat: int
    handle: str


class Room(BaseModel):
    roomId: UUID
    rulesetId: UUID
    region: str
    revision: int
    seat: int
    status: Literal["open", "paired", "closed", "expired"]
    seats: list[Participant]
    expiresAt: datetime
    serverTime: datetime
    matchId: UUID | None
    prepareBy: datetime | None
    reason: str | None
    code: str | None = None


def unavailable() -> ApiError:
    return ApiError(404, "ROOM_UNAVAILABLE", "Room unavailable. Check the code or ask for a new one.")


def room_view(db: Connection, actor: UUID, room_id: UUID) -> Room:
    row = db.execute(text("""
        SELECT r.*,h.handle AS host,g.handle AS guest,m.id AS mid,m.deadline_at,
               clock_timestamp() AS server_time
        FROM fitduel.rooms r
        JOIN fitduel.profiles h ON h.user_id=r.host_id
        LEFT JOIN fitduel.profiles g ON g.user_id=r.guest_id
        LEFT JOIN fitduel.matches m ON m.room_id=r.id
        WHERE r.id=:rid AND :uid IN (r.host_id,r.guest_id)
    """), {"rid": room_id, "uid": actor}).one_or_none()
    if not row:
        raise unavailable()
    seats = [Participant(seat=1, handle=row.host)]
    if row.guest:
        seats.append(Participant(seat=2, handle=row.guest))
    return Room(roomId=row.id, rulesetId=row.ruleset_id, region=row.region, revision=row.revision,
                seat=1 if actor == row.host_id else 2, status=row.status, seats=seats,
                expiresAt=row.expires_at, serverTime=row.server_time, matchId=row.mid,
                prepareBy=row.deadline_at, reason=row.close_reason)


def ensure_idle(db: Connection, actor: UUID) -> None:
    if db.scalar(text("SELECT 1 FROM fitduel.activities WHERE user_id=:uid"), {"uid": actor}):
        raise ApiError(409, "ACTIVITY_EXISTS", "Resume or leave your existing activity first.")


def rate_limit(resources: Resources, request: Request, session: Session, service: GuestSessions) -> None:
    # Keep login, room admission and passive status polling on separate budgets.
    source = service.digest("source", request.headers.get("x-real-ip", "local"))
    for scope, limit in ((str(session.user_id), 15), (source, 60)):
        key = resources.prefix + ":room-write:" + scope
        with resources.cache.pipeline() as pipe:
            pipe.incr(key)
            pipe.expire(key, 60, nx=True)
            pipe.pttl(key)
            count, _, ttl = pipe.execute()
        if count > limit:
            raise ApiError(429, "RATE_LIMITED", "Too many attempts. Try again shortly.", max(1, ttl))


def replay(db: Connection, uid: UUID, operation: str, key: UUID, digest: str) -> Room | None:
    prior = db.execute(text("""
        SELECT body_hash,resource_id FROM fitduel.idempotency
        WHERE user_id=:uid AND operation=:op AND request_key=:key AND expires_at>clock_timestamp()
    """), {"uid": uid, "op": operation, "key": key}).one_or_none()
    if not prior:
        return None
    if not hmac.compare_digest(prior.body_hash, digest):
        raise ApiError(409, "REQUEST_CONFLICT", "Use a new request key for a different action.")
    return room_view(db, uid, prior.resource_id)


def remember(db: Connection, uid: UUID, operation: str, key: UUID, digest: str, room_id: UUID) -> None:
    db.execute(text("""
        INSERT INTO fitduel.idempotency
            (user_id,operation,request_key,body_hash,response_code,resource_id,expires_at)
        VALUES (:uid,:op,:key,:digest,:status,:rid,clock_timestamp()+interval '24 hours')
    """), {"uid": uid, "op": operation, "key": key, "digest": digest,
           "status": 200 if operation == "room.rotate" else 201, "rid": room_id})


def routes(settings: ApiSettings, rules_id: UUID, version: int) -> APIRouter:
    service = GuestSessions(settings, version)
    secret = settings.room_hmac_key.get_secret_value().encode()

    def code_hash(code: str) -> str:
        return hmac.digest(secret, code.encode(), "sha256").hex()

    def validate(request: Request) -> None:
        if not settings.enable_lobbies:
            raise ApiError(404, "LOBBIES_DISABLED", "Private rooms are disabled.")
        accepts_body = request.method == "POST" and request.url.path in ("/api/v1/rooms", "/api/v1/rooms/join")
        if request.query_params or (not accepts_body and request.headers.get("content-length", "0") != "0"):
            raise ApiError(422, "INVALID_REQUEST", "Unexpected request fields.")
        if request.method == "POST" and not request.url.path.endswith("/leave") and len(
            request.headers.getlist("idempotency-key")
        ) != 1:
            raise ApiError(422, "INVALID_REQUEST", "One request key is required.")

    router = APIRouter(prefix="/api/v1", tags=["Private lobby"], dependencies=[Depends(validate)],
                       responses={s: {"model": ErrorBody} for s in (401, 403, 404, 409, 413, 422, 429, 500, 503)})

    def issue(request: Request, key: UUID, body: CreateRoom | None, existing: UUID | None) -> Room:
        operation = "room.rotate" if existing else "room.create"
        digest = service.digest(operation, body.model_dump_json() if body else str(existing))
        resources: Resources = request.app.state.resources
        with resources.db.begin() as db:
            session = service.authenticate(db, request)
            rate_limit(resources, request, session, service)
            uid = session.user_id
            lock_users(db, uid)
            release_inactive(db, uid)
            prior = replay(db, uid, operation, key, digest)
            if prior:
                return prior
            if body:
                if body.rulesetId != str(rules_id) or body.region != settings.region:
                    raise ApiError(409, "RULESET_CHANGED", "Refresh to load the current room settings.")
                ensure_idle(db, uid)
            rid = existing or uuid4()
            for _ in range(5):
                code = "".join(secrets.choice(ALPHABET) for _ in range(8))
                params = {"rid": rid, "uid": uid, "hash": code_hash(code),
                          "rules": rules_id, "region": settings.region}
                try:
                    with db.begin_nested():
                        if existing:
                            changed = db.scalar(text("""
                                UPDATE fitduel.rooms SET code_hash=:hash, revision=revision+1
                                WHERE id=:rid AND host_id=:uid AND status='open'
                                  AND expires_at>clock_timestamp() AND code_hash<>:hash RETURNING id
                            """), params)
                            if not changed:
                                raise unavailable()
                        else:
                            db.execute(text("""
                                INSERT INTO fitduel.rooms(id,ruleset_id,region,host_id,code_hash)
                                VALUES (:rid,:rules,:region,:uid,:hash)
                            """), params)
                except IntegrityError as error:
                    if getattr(getattr(error.orig, "diag", None), "constraint_name", "") == "rooms_code_hash_key":
                        continue
                    raise
                remember(db, uid, operation, key, digest, rid)
                room = room_view(db, uid, rid)
                room.code = code
                return room
            raise ApiError(503, "UNAVAILABLE", "Could not issue an invite. Try again shortly.")

    @router.post("/rooms", status_code=201)
    def create(request: Request, body: CreateRoom, idempotency_key: Key) -> Room:
        return issue(request, idempotency_key, body, None)

    @router.post("/rooms/{room_id}/rotate")
    def rotate(request: Request, room_id: UUID, idempotency_key: Key) -> Room:
        return issue(request, idempotency_key, None, room_id)

    @router.post("/rooms/join", status_code=201)
    def join(request: Request, body: JoinRoom, idempotency_key: Key) -> Room:
        resources: Resources = request.app.state.resources
        with resources.db.begin() as db:
            session = service.authenticate(db, request)
            rate_limit(resources, request, session, service)
            code = body.code.strip().upper()
            if len(code) != 8 or not body.code.isascii() or any(c not in ALPHABET for c in code):
                raise unavailable()
            uid = session.user_id
            digest = code_hash(code)
            host = db.scalar(text("SELECT host_id FROM fitduel.rooms WHERE code_hash=:hash"), {"hash": digest})
            lock_users(db, host or uid, uid)
            release_inactive(db, uid)
            prior = replay(db, uid, "room.join", idempotency_key, digest)
            if prior:
                return prior
            ensure_idle(db, uid)
            if not host or host == uid:
                raise unavailable()
            release_inactive(db, host)
            # Recheck the invite under the room lock after serializing both
            # activity slots. The database transition reserves both or neither.
            rid = db.scalar(text("""
                UPDATE fitduel.rooms SET status='paired',guest_id=:uid,revision=revision+1
                WHERE host_id=:host AND status='open' AND code_hash=:hash AND expires_at>clock_timestamp()
                  AND ruleset_id=:rules AND region=:region
                  AND NOT EXISTS (SELECT 1 FROM fitduel.blocks
                      WHERE (actor_id=:host AND target_id=:uid) OR (actor_id=:uid AND target_id=:host))
                RETURNING id
            """), {"uid": uid, "host": host, "hash": digest, "rules": rules_id, "region": settings.region})
            if rid is None:
                raise unavailable()
            remember(db, uid, "room.join", idempotency_key, digest, rid)
            return room_view(db, uid, rid)

    @router.get("/rooms/{room_id}")
    def read_room(request: Request, room_id: UUID) -> Room:
        resources: Resources = request.app.state.resources
        with resources.db.begin() as db:
            uid = service.authenticate(db, request).user_id
            release_inactive(db, uid)
            return room_view(db, uid, room_id)

    @router.get("/matches/{match_id}/room")
    def resume(request: Request, match_id: UUID) -> Room:
        resources: Resources = request.app.state.resources
        with resources.db.begin() as db:
            uid = service.authenticate(db, request).user_id
            release_inactive(db, uid)
            rid = db.scalar(text("""
                SELECT m.room_id FROM fitduel.matches m JOIN fitduel.players p ON p.match_id=m.id
                WHERE m.id=:mid AND p.user_id=:uid
            """), {"mid": match_id, "uid": uid})
            if not rid:
                raise unavailable()
            return room_view(db, uid, rid)

    def end(request: Request, room_id: UUID, paired: bool) -> Response:
        resources: Resources = request.app.state.resources
        with resources.db.begin() as db:
            uid = service.authenticate(db, request).user_id
            lock_users(db, uid)
            release_inactive(db, uid)
            row = db.execute(text("""
                SELECT status FROM fitduel.rooms WHERE id=:rid AND :uid IN (host_id,guest_id) FOR UPDATE
            """), {"uid": uid, "rid": room_id}).one_or_none()
            if not row:
                raise unavailable()
            if row.status in ("open", "paired"):
                if paired != (row.status == "paired"):
                    raise ApiError(409, "ROOM_CHANGED", "This room changed. Refresh to see the players.")
                db.execute(text("""
                    UPDATE fitduel.rooms SET status='closed',closed_at=clock_timestamp(),
                           close_reason='cancelled',revision=revision+1 WHERE id=:rid
                """), {"rid": room_id})
        return Response(status_code=204)

    @router.delete("/rooms/{room_id}", status_code=204)
    def cancel(request: Request, room_id: UUID) -> Response:
        return end(request, room_id, False)

    @router.post("/rooms/{room_id}/leave", status_code=204)
    def leave(request: Request, room_id: UUID) -> Response:
        return end(request, room_id, True)

    return router
