"""Idempotent local fixture using the exact approved rules embedded in the web build."""

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import create_engine, text

from app.config import DatabaseSettings

DATA = Path(__file__).resolve().parents[1] / "data"


def fixture(directory: Path = DATA) -> dict[str, Any]:
    policy = json.loads((directory / "pushup.v1.json").read_text())
    manifest = json.loads((directory / "manifest.json").read_text())
    encoded = json.dumps(policy, separators=(",", ":"), ensure_ascii=False)
    digest = hashlib.sha256(encoded.encode()).hexdigest()
    if (policy["status"] != "approved" or digest != manifest["rules"]["sha256"]
            or policy["version"] != manifest["rules"]["version"]):
        raise ValueError("Seed rules do not match the approved client manifest")
    match = policy["match"]
    identity = f"fitduel:rules:{policy['exercise']}:{policy['version']}"
    return dict(
        id=uuid5(NAMESPACE_URL, identity), event_id=uuid5(NAMESPACE_URL, identity + ":ready"),
        exercise=policy["exercise"], version=policy["version"], limits=encoded,
        duration=match["durationMs"], prep=match["prepMs"],
        countdown=match["countdownMs"], grace=match["graceMs"],
        engine=manifest["engine"]["sourceSha256"], model=manifest["model"]["sha256"],
    )


def seed(settings: DatabaseSettings, profile: str) -> None:
    if profile != settings.app_env or settings.dsn().username != "fitduel_owner":
        raise ValueError("Seed requires a matching disposable or local owner profile")
    values = fixture()
    db = create_engine(settings.dsn(), hide_parameters=True)
    try:
        with db.begin() as conn:
            # Never silently replace a policy under the same version. Refresh
            # engine/model pins on rebuild without generating another job.
            conn.execute(text("""
                INSERT INTO fitduel.rulesets AS r
                    (id, exercise, version, duration_ms, prep_ms, countdown_ms, grace_ms,
                     limits, engine_hash, model_hash)
                VALUES (:id, :exercise, :version, :duration, :prep, :countdown, :grace,
                        CAST(:limits AS jsonb), :engine, :model)
                ON CONFLICT (exercise,version) DO UPDATE SET
                    engine_hash = excluded.engine_hash, model_hash = excluded.model_hash
                WHERE r.limits = excluded.limits AND r.id = excluded.id
                  AND (r.engine_hash, r.model_hash) IS DISTINCT FROM
                      (excluded.engine_hash, excluded.model_hash)
            """), values)
            found = conn.scalar(text("""
                SELECT 1 FROM fitduel.rulesets WHERE id=:id AND limits=CAST(:limits AS jsonb)
                  AND duration_ms=:duration AND prep_ms=:prep AND countdown_ms=:countdown AND grace_ms=:grace
            """), values)
            if not found:
                raise RuntimeError("Existing rules do not match the approved seed")
            conn.execute(text("""
                INSERT INTO fitduel.outbox (id,topic,aggregate_id,revision,payload)
                VALUES (:event_id,'rules.ready',:id,:version,'{}')
                ON CONFLICT (topic,aggregate_id,revision) DO NOTHING
            """), values)
    finally:
        db.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", required=True, choices=("local", "test"))
    seed(DatabaseSettings(), parser.parse_args().profile)
    print("Verified approved local rules and bootstrap event.")
