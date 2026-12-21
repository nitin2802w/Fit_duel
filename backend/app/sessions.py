"""Guest credentials are opaque. Only keyed digests cross the database boundary."""

import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from fastapi import Request
from pydantic import BaseModel, ConfigDict
from sqlalchemy import Connection, text
from sqlalchemy.exc import IntegrityError

from app.config import ApiSettings
from app.errors import ApiError
from app.resources import Resources

POLICY = "guest-v1"
IDLE_SECONDS = 30 * 60
SESSION_SECONDS = 12 * 3600
GUEST_SECONDS = 24 * 3600


class GuestInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    policyVersion: str
    rulesetVersion: int
    accepted: bool


@dataclass(frozen=True)
class Session:
    user_id: UUID
    session_id: UUID
    handle: str
    guest_expiry: datetime
    expiry: datetime
    idle_expiry: datetime
    csrf: str


class GuestSessions:
    def __init__(self, settings: ApiSettings, rules_version: int):
        self.secret = settings.session_key.get_secret_value().encode()
        self.rules_version = rules_version
        # ApiSettings permits only HTTP loopback local/test deployments.
        self.cookie = f"fitduel_{settings.app_env}_{urlsplit(settings.public_origin).port}"

    def digest(self, purpose: str, value: str) -> str:
        return hmac.digest(self.secret, f"{purpose}:{value}".encode(), "sha256").hex()

    def limit(self, resources: Resources, request: Request) -> None:
        # nginx overwrites X-Real-IP. The API has no published port.
        source = request.headers.get("x-real-ip", "local")
        key = resources.prefix + ":guest-create:" + self.digest("source", source)
        with resources.cache.pipeline() as pipeline:
            pipeline.incr(key)
            pipeline.expire(key, 60, nx=True)
            pipeline.pttl(key)
            count, _, ttl = pipeline.execute()
        if count > 12:
            raise ApiError(429, "RATE_LIMITED", "Too many attempts. Try again shortly.", max(1, ttl))

    def lookup(self, db: Connection, token: str, *, lock: bool) -> Session | None:
        if not re.fullmatch(r"[0-9a-f]{64}", token):
            return None
        statement = """
            SELECT u.id, s.id AS sid, p.handle, u.expires_at AS guest_expiry, s.expires_at,
                   LEAST(s.expires_at, u.expires_at, s.last_seen_at + make_interval(secs => :idle))
                       AS idle_expiry, s.csrf_hash
              FROM fitduel.sessions s
              JOIN fitduel.users u ON u.id=s.user_id
              JOIN fitduel.profiles p ON p.user_id=u.id
             WHERE s.token_hash=:token AND s.revoked_at IS NULL AND s.expires_at > now()
               AND s.last_seen_at + make_interval(secs => :idle) > now()
               AND u.kind='guest' AND u.status='active' AND u.deleted_at IS NULL AND u.expires_at > now()
               AND EXISTS (SELECT 1 FROM fitduel.acceptances a
                           WHERE a.user_id=u.id AND a.policy='guest' AND a.version=:policy
                             AND a.withdrawn_at IS NULL)
        """
        if lock:
            statement += " FOR UPDATE OF s"
        row = db.execute(text(statement), {
            "token": self.digest("token", token), "idle": IDLE_SECONDS, "policy": POLICY,
        }).one_or_none()
        if row is None:
            return None
        csrf = self.digest("csrf", token)
        if not hmac.compare_digest(self.digest("stored-csrf", csrf), row.csrf_hash):
            return None
        return Session(row.id, row.sid, row.handle, row.guest_expiry, row.expires_at, row.idle_expiry, csrf)

    def authenticate(self, db: Connection, request: Request) -> Session:
        write = request.method != "GET"
        session = self.lookup(db, request.cookies.get(self.cookie, ""), lock=write)
        if session is None:
            raise ApiError(401, "NO_SESSION", "Start a guest session to continue.")
        if write:
            verify_csrf(request, session)
        return session

    def create(self, db: Connection, request: Request, body: GuestInput, key: UUID) -> tuple[Session, str | None]:
        current = self.lookup(db, request.cookies.get(self.cookie, ""), lock=True)
        body_hash = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
        if current:
            verify_csrf(request, current)
        prior = db.execute(text("""
            SELECT user_id, body_hash FROM fitduel.idempotency
             WHERE operation='guest.create' AND request_key=:key
        """), {"key": key}).one_or_none()
        if prior:
            # The request key alone can never restore another browser's credentials.
            if current and current.user_id == prior.user_id and prior.body_hash == body_hash:
                return current, None
            raise ApiError(409, "REQUEST_CONFLICT", "Refresh to check your guest session.")
        if current:
            raise ApiError(409, "SESSION_ACTIVE", "Sign out before starting a new guest session.")
        if not body.accepted or body.policyVersion != POLICY:
            raise ApiError(422, "POLICY_REQUIRED", "Review and accept the current guest policy.")
        if body.rulesetVersion != self.rules_version:
            raise ApiError(409, "RULESET_CHANGED", "Refresh to load the current rules.")
        token = secrets.token_hex(32)
        values = {
            "uid": uuid4(), "sid": uuid4(), "handle": "guest_" + secrets.token_hex(5),
            "token": self.digest("token", token), "csrf": self.digest("stored-csrf", self.digest("csrf", token)),
            "policy": POLICY, "key": key, "body": body_hash,
            "session_seconds": SESSION_SECONDS, "guest_seconds": GUEST_SECONDS,
        }
        try:
            db.execute(text("""
                INSERT INTO fitduel.users (id, kind, status, expires_at)
                VALUES (:uid, 'guest', 'active', now()+make_interval(secs => :guest_seconds))
            """), values)
            db.execute(text("""
                INSERT INTO fitduel.idempotency
                    (user_id, operation, request_key, body_hash, response_code, resource_id, expires_at)
                VALUES (:uid, 'guest.create', :key, :body, 201, :uid, now()+interval '24 hours')
            """), values)
            db.execute(text("""
                INSERT INTO fitduel.profiles (user_id, handle, avatar_key) VALUES (:uid, :handle, 'guest')
            """), values)
            db.execute(text("""
                INSERT INTO fitduel.acceptances (user_id, policy, version) VALUES (:uid, 'guest', :policy)
            """), values)
            db.execute(text("""
                INSERT INTO fitduel.sessions (id, user_id, token_hash, csrf_hash, expires_at)
                VALUES (:sid, :uid, :token, :csrf, now()+make_interval(secs => :session_seconds))
            """), values)
        except IntegrityError as error:
            if getattr(error.orig, "sqlstate", None) != "23505":
                raise
            raise ApiError(409, "REQUEST_CONFLICT", "Refresh to check your guest session.") from None
        created = self.lookup(db, token, lock=False)
        if created is None:
            raise ApiError(503, "UNAVAILABLE", "Unable to create a guest session.")
        audit(db, created, request, "guest.created")
        return created, token


def verify_csrf(request: Request, session: Session) -> None:
    tokens = request.headers.getlist("x-csrf-token")
    if len(tokens) != 1 or not hmac.compare_digest(tokens[0].encode(), session.csrf.encode()):
        raise ApiError(403, "CSRF_INVALID", "Refresh the page and try again.")


def audit(db: Connection, session: Session, request: Request, action: str) -> None:
    db.execute(text("""
        INSERT INTO fitduel.audit_log (id, actor_id, action, target_type, target_id, request_id, reason)
        VALUES (:id, :uid, :action, 'session', :sid, :rid, 'user_request')
    """), {"id": uuid4(), "uid": session.user_id, "sid": session.session_id,
           "action": action, "rid": request.state.request_id})
