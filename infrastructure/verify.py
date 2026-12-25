"""FD-04 integration checks. Only a fresh, random test project can be reset."""

import json
import os
import re
import secrets
import socket
import subprocess
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

from stack import ROOT, template, validate


def require(ok: bool, description: str) -> None:
    if not ok:
        raise RuntimeError(description)


def wait_for(check: Callable[[], bool], description: str, timeout: int = 45) -> None:
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        try:
            if check():
                return
        except OSError:
            pass
        time.sleep(1)
    raise RuntimeError(f"Timeout waiting for {description}")


class TestStack:
    def __init__(self, env_file: Path):
        self.name = "fitduel-test-" + secrets.token_hex(8)
        self.env_file = env_file
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        self.origin = f"http://127.0.0.1:{port}"
        text = template(test_port=port)
        self.values = validate(text, test=True)
        self.env_file.write_text(text, encoding="utf-8")
        self.env = {k: v for k, v in os.environ.items()
                    if k not in self.values and not k.startswith("COMPOSE_")}

    def compose(self, *args: str, capture: bool = False) -> str:
        cmd = ["docker", "compose", "--project-name", self.name, "--env-file", str(self.env_file),
               "--file", str(ROOT / "docker-compose.yml"), *args]
        result = subprocess.run(cmd, cwd=ROOT, env=self.env, check=True, text=True,
                                stdout=subprocess.PIPE if capture else None, timeout=900)
        return (result.stdout or "").strip()

    def reset(self) -> None:
        # Never read a caller-provided project, database or Compose file.
        if not re.fullmatch(r"fitduel-test-[a-f0-9]{16}", self.name):
            raise RuntimeError("Refusing to reset a non-test project")
        current = validate(self.env_file.read_text(encoding="utf-8"), test=True)
        require(current == self.values, "Refusing reset after configuration change")
        self.compose("down", "--volumes", "--timeout", "10")

    def sql(self, statement: str) -> str:
        return self.compose("exec", "-T", "postgres", "psql", "-X", "-qAt",
                            "-v", "ON_ERROR_STOP=1", "-U", "fitduel_owner",
                            "-d", "fitduel_test", "-c", statement, capture=True)

    def read(self, path: str) -> tuple[int, bytes]:
        try:
            with urlopen(self.origin + path, timeout=10) as response:
                return response.status, response.read()
        except HTTPError as error:
            return error.code, error.read()

    def ready(self, failed: str | None = None) -> bool:
        status, body = self.read("/api/v1/health/ready")
        if status != (503 if failed else 200):
            return False
        checks = json.loads(body)["checks"]
        require(set(checks) == {"worker", "postgres", "redis"}, "Unexpected readiness data")
        require(not any(self.values[k].encode() in body for k in
                        ("POSTGRES_PASSWORD", "APP_DB_PASSWORD", "SESSION_KEY", "ROOM_HMAC_KEY")),
                "Credentials in readiness response")
        return not checks[failed] if failed else all(checks.values())

    def start(self) -> None:
        self.compose("config", "--quiet")
        self.compose("up", "-d", "--build", "--wait", "--wait-timeout", "180")
        wait_for(self.ready, "healthy platform")
        require(b"FitDuel" in self.read("/")[1], "Missing web app")
        status = json.loads(self.read("/api/v1/status")[1])
        manifest = json.loads(self.read("/vision/manifest.json")[1])
        require(status["multiplayer"] is False and
                status["engineHash"] == manifest["engine"]["sourceSha256"] and
                status["modelHash"] == manifest["model"]["sha256"] and
                status["rulesetVersion"] == manifest["rules"]["version"], "Manifest mismatch")
        for service in ("api", "worker", "postgres", "redis"):
            info = self.compose("ps", "--format", "json", service, capture=True)
            require("->" not in json.loads(info)["Ports"], f"Published private service {service}")
        require(self.sql("SELECT current_database()") == "fitduel_test", "Wrong database")
        require(self.sql("SELECT version_num FROM alembic_version") == "0003_rooms", "Wrong revision")
        require(self.sql("SELECT has_schema_privilege('fitduel_app','fitduel','CREATE')") == "f",
                "Application role has schema ownership")
        print("PASS isolated boot, API, private ports, manifest and permissions", flush=True)

    def room_rollback(self) -> None:
        require(self.sql("SELECT current_database()") == "fitduel_test", "Expected disposable DB")
        self.compose("stop", "api", "worker")
        command = ("run", "--rm", "--no-deps", "-T", "migrate", "alembic")
        self.compose(*command, "downgrade", "0002_guests")
        require(self.sql("SELECT to_regclass('fitduel.rooms') IS NULL") == "t", "Room rollback failed")
        self.compose(*command, "upgrade", "head")
        require(self.sql("SELECT count(*) FROM fitduel.rulesets") == "1", "Lost seeded policy")
        require(self.sql("SELECT version_num FROM alembic_version") == "0003_rooms", "Upgrade failed")
        print("PASS isolated room migration rollback and re-upgrade", flush=True)

    def replay(self) -> None:
        query = """SELECT count(*), min(id::text), min(created_at::text)
                   FROM fitduel.rulesets UNION ALL
                   SELECT count(*), min(id::text), min(created_at::text) FROM fitduel.outbox"""
        before = self.sql(query)
        require(len(before.splitlines()) == 2 and all(s.startswith("1|") for s in before.splitlines()),
                "Incorrect bootstrap rows")
        for _ in range(2):
            self.compose("run", "--rm", "--no-deps", "-T", "migrate",
                         "python", "-m", "app.seed", "--profile", "test")
        require(self.sql(query) == before, "Seed replay changed identities")
        self.compose("restart", "api", "worker")
        wait_for(self.ready, "restart")
        require(self.sql(query) == before, "Restart changed seed")
        print("PASS idempotent seed replay and restart", flush=True)

    def failover(self) -> None:
        for service in ("worker", "redis", "postgres"):
            self.compose("stop", service)
            wait_for(lambda svc=service: self.ready(svc), f"{service} readiness failure")
            require(self.read("/api/v1/health/live")[0] == 200, "Liveness depends on external services")
            if service == "worker":
                self.sql("""UPDATE fitduel.outbox SET sent_at=NULL, lease_until=now()+interval '2 minutes'
                            WHERE topic='rules.ready'""")
            self.compose("start", service)
            wait_for(self.ready, f"{service} recovery")
            if service == "worker":
                require(self.sql("SELECT attempts FROM fitduel.outbox") == "1", "Claimed an active lease")
                self.sql("UPDATE fitduel.outbox SET lease_until=now()-interval '1 second'")
                wait_for(lambda: self.sql("SELECT attempts FROM fitduel.outbox WHERE sent_at IS NOT NULL")
                         == "2", "expired lease delivery")
            print(f"PASS {service} loss, continued liveness and recovery", flush=True)
        require(self.sql("SELECT count(*) FROM fitduel.outbox WHERE sent_at IS NOT NULL") == "1",
                "Database did not persist across restart")


def verify() -> None:
    from guest_checks import guest_checks
    from room_checks import room_checks

    with tempfile.TemporaryDirectory(prefix="fitduel-test-") as folder:
        stack = TestStack(Path(folder) / "test.env")
        try:
            stack.start()
            guest_checks(stack)
            stack.replay()
            # The disposable Redis restart clears the guest throttle exercised above.
            stack.failover()
            if os.environ.get("FITDUEL_CHECK_BROWSER") == "1":
                subprocess.run(["node", "infrastructure/browser.mjs"], cwd=ROOT, check=True,
                               env={**stack.env, "FITDUEL_TEST_ORIGIN": stack.origin}, timeout=180)
            room_checks(stack)
            stack.room_rollback()
        finally:
            stack.reset()
    print("PASS test-only reset. Local volumes left untouched.", flush=True)


if __name__ == "__main__":
    verify()
