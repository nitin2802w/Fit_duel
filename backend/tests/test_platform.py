import json
import secrets
from unittest.mock import MagicMock
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from redis.exceptions import ConnectionError as RedisFailure
from sqlalchemy.exc import OperationalError

from app.api import create_app
from app.config import ApiSettings, RuntimeSettings
from app.resources import Resources
from app.seed import DATA, fixture, seed
from app.sessions import GuestSessions
from app.worker import ACK, RETRY, process_jobs


@pytest.fixture
def settings(monkeypatch):
    for name, value in {
        "APP_ENV": "test",
        "DATABASE_URL": f"postgresql+psycopg://fitduel_app:{secrets.token_hex(32)}@postgres:5432/fitduel_test",
        "REDIS_URL": "redis://redis:6379/0",
        "REGION": "local",
        "RELEASE_SHA": "local",
        "SESSION_KEY": secrets.token_hex(32),
        "ROOM_HMAC_KEY": secrets.token_hex(32),
        "PUBLIC_ORIGIN": "http://127.0.0.1:8081",
        "ALLOWED_ORIGINS": "http://127.0.0.1:8081",
    }.items():
        monkeypatch.setenv(name, value)
    return ApiSettings()


@pytest.mark.parametrize("key", ["SESSION_KEY", "ROOM_HMAC_KEY", "DATABASE_URL", "REDIS_URL", "APP_ENV"])
def test_missing_config_is_redacted(monkeypatch, settings, key):
    monkeypatch.delenv(key)
    with pytest.raises(ValidationError) as error:
        ApiSettings()
    assert settings.session_key.get_secret_value() not in str(error.value)
    assert settings.database_url.get_secret_value() not in str(error.value)


@pytest.mark.parametrize(("key", "value"), [
    ("APP_ENV", "production"), ("SESSION_KEY", "short"), ("ALLOWED_ORIGINS", "*"),
    ("REDIS_URL", "redis://external:6379"), ("LOG_LEVEL", "bad"),
    ("ENABLE_PRIVATE", "true"), ("ENABLE_RANKED", "true"), ("ENABLE_CUPS", "true"),
    ("ENABLE_CASUAL", "true"), ("RELEASE_SHA", "invalid"),
])
def test_bad_config_rejected(settings, monkeypatch, key, value):
    monkeypatch.setenv(key, value)
    with pytest.raises(ValidationError):
        ApiSettings()


def test_constrained_profiles_and_roles(settings, monkeypatch):
    with pytest.raises(ValueError):
        seed(settings, "local")
    monkeypatch.setenv("DATABASE_URL", settings.database_url.get_secret_value().replace("_app:", "_owner:"))
    with pytest.raises(ValidationError):
        RuntimeSettings()
    monkeypatch.setenv("APP_ENV", "local")
    with pytest.raises(ValidationError):
        RuntimeSettings()


def test_secret_separation(settings, monkeypatch):
    monkeypatch.setenv("ROOM_HMAC_KEY", settings.session_key.get_secret_value())
    with pytest.raises(ValidationError):
        ApiSettings()
    monkeypatch.delenv("SESSION_KEY")
    monkeypatch.delenv("ROOM_HMAC_KEY")
    assert RuntimeSettings().prefix == "fitduel:test:local"


def test_seed_reproducible_and_integrity_checked(tmp_path):
    assert fixture() == fixture()
    manifest = (DATA / "manifest.json").read_text()
    (tmp_path / "manifest.json").write_text(manifest)
    policy = json.loads((DATA / "pushup.v1.json").read_text())
    policy["match"]["durationMs"] += 1
    (tmp_path / "pushup.v1.json").write_text(json.dumps(policy))
    with pytest.raises(ValueError, match="manifest"):
        fixture(tmp_path)


@pytest.mark.parametrize("failure", ["postgres", "redis", "worker", None])
def test_health_is_bounded_and_sanitized(settings, failure):
    db, cache = MagicMock(), MagicMock()
    db.connect.return_value.__enter__.return_value.scalar.return_value = 1
    cache.get.return_value = "local"
    if failure == "postgres":
        db.connect.side_effect = OperationalError(None, None, Exception("private error"))
    if failure == "redis":
        cache.ping.side_effect = RedisFailure("private error")
    if failure == "worker":
        cache.get.return_value = "other-release"
    app = create_app(settings)
    with TestClient(app) as client:
        app.state.resources = Resources(db, cache, settings.prefix)
        assert client.get("/api/v1/health/live").json() == {"status": "alive"}
        response = client.get("/api/v1/health/ready")
        assert response.status_code == (503 if failure else 200)
        if failure:
            assert not response.json()["checks"][failure]
        assert "private error" not in response.text
        status = client.get("/api/v1/status")
        assert status.json()["multiplayer"] is False
        assert settings.session_key.get_secret_value() not in status.text
        assert settings.database_url.get_secret_value() not in response.text


def test_worker_retries_delivery_before_acknowledging(settings):
    db, cache = MagicMock(), MagicMock()
    conn = db.begin.return_value.__enter__.return_value
    job = MagicMock(id="id", attempts=1, aggregate_id="rules", revision=1)
    conn.execute.return_value.all.return_value = [job]
    cache.delete.side_effect = RedisFailure()
    resources = Resources(db, cache, settings.prefix)
    with pytest.raises(RedisFailure):
        process_jobs(resources)
    conn.execute.assert_called_with(RETRY, {"id": "id", "attempt": 1})
    job.attempts = 2
    cache.delete.side_effect = None
    process_jobs(resources)
    conn.execute.assert_called_with(ACK, {"id": "id", "attempt": 2})
    cache.delete.assert_called_with("fitduel:test:local:rules:rules:1")


@pytest.mark.parametrize("path", ["/auth/touch", "/auth/logout", "/auth/guest", "/rooms", "/rooms/join"])
def test_missing_origin_never_reaches_storage(settings, path):
    app = create_app(settings)
    with TestClient(app) as client:
        resources = MagicMock()
        app.state.resources = resources
        result = client.post("/api/v1" + path)
        assert result.status_code == 403
        assert result.json()["code"] == "ORIGIN_DENIED"
        assert result.json()["requestId"] == result.headers["X-Request-ID"]
        assert not resources.mock_calls


@pytest.mark.parametrize("body", [
    {"accepted": "true"}, {"policyVersion": 1}, {"rulesetVersion": True}, {"member": True},
])
def test_invalid_guest_input_never_echoed(settings, body):
    with TestClient(create_app(settings)) as client:
        headers = {"Origin": settings.public_origin, "Idempotency-Key": str(uuid4())}
        result = client.post("/api/v1/auth/guest", headers=headers,
                             json={"policyVersion": "guest-v1", "rulesetVersion": 1, "accepted": True, **body})
        assert result.status_code == 422
        assert result.json()["code"] == "INVALID_REQUEST"
        assert set(result.json()) == {"code", "message", "requestId"}


def test_guest_storage_failures_are_redacted(settings):
    app = create_app(settings)
    with TestClient(app) as client:
        resources = MagicMock()
        app.state.resources = resources
        resources.cache.pipeline.side_effect = RedisFailure("private failure")
        headers = {"Origin": settings.public_origin, "Idempotency-Key": str(uuid4())}
        create = client.post("/api/v1/auth/guest", headers=headers,
                             json={"policyVersion": "guest-v1", "rulesetVersion": 1, "accepted": True})
        resources.db.begin.assert_not_called()
        resources.db.connect.side_effect = OperationalError(None, None, Exception("private failure"))
        me = client.get("/api/v1/me")
        for result in (create, me):
            assert result.status_code == 503
            assert result.json()["code"] == "UNAVAILABLE"
            assert UUID(result.json()["requestId"]).version == 4
            assert "private failure" not in result.text
            assert "Set-Cookie" not in result.headers


def test_lobby_gate_never_enables_live_play(settings):
    with TestClient(create_app(settings.model_copy(update={"enable_lobbies": False}))) as client:
        status = client.get("/api/v1/status").json()
        assert status["privateLobby"] is False and status["multiplayer"] is False
        assert client.get("/api/v1/rooms/" + str(uuid4())).json()["code"] == "LOBBIES_DISABLED"


def test_guest_digest_purposes_and_keys_are_distinct(settings):
    service = GuestSessions(settings, 1)
    token = secrets.token_hex(32)
    digests = {service.digest(purpose, token) for purpose in ("csrf", "stored-csrf", "token", "source")}
    assert len(digests) == 4 and token not in digests
    second = ApiSettings(session_key=secrets.token_hex(32))
    assert GuestSessions(second, 1).digest("token", token) not in digests
