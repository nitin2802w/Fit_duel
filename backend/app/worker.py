"""Process bootstrap events at least once. Redis contains no authoritative state."""

import logging
import signal
import time
from pathlib import Path
from threading import Event
from typing import Any

from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from app.config import RuntimeSettings
from app.lobby import release_inactive
from app.resources import Resources, connect

HEARTBEAT_FILE = Path("/tmp/fitduel-worker.ok")
LOG = logging.getLogger("fitduel.worker")
CLAIM = text("""
    WITH due AS (
        SELECT id FROM fitduel.outbox
        WHERE topic='rules.ready' AND sent_at IS NULL AND available_at <= now()
          AND (lease_until IS NULL OR lease_until <= now())
        ORDER BY available_at, id LIMIT 10 FOR UPDATE SKIP LOCKED
    )
    UPDATE fitduel.outbox AS o
    SET attempts=o.attempts+1, lease_until=now()+interval '20 seconds'
    FROM due WHERE o.id=due.id
    RETURNING o.id, o.aggregate_id, o.revision, o.attempts
""")
ACK = text("""
    UPDATE fitduel.outbox SET sent_at=now(), lease_until=NULL
    WHERE id=:id AND attempts=:attempt AND sent_at IS NULL
""")
RETRY = text("""
    UPDATE fitduel.outbox SET lease_until=NULL,
        available_at=now()+make_interval(secs => LEAST(60,power(2,LEAST(attempts,6)))::int)
    WHERE id=:id AND attempts=:attempt AND sent_at IS NULL
""")


def process_jobs(resources: Resources) -> None:
    with resources.db.begin() as conn:
        events = conn.execute(CLAIM).all()
    for job in events:
        # An interrupted delivery can be repeated. Delete the same disposable
        # cache entry on every attempt and never hold a DB lock during Redis IO.
        params = {"id": job.id, "attempt": job.attempts}
        try:
            resources.cache.delete(f"{resources.prefix}:rules:{job.aggregate_id}:{job.revision}")
        except RedisError:
            with resources.db.begin() as conn:
                conn.execute(RETRY, params)
            raise
        with resources.db.begin() as conn:
            conn.execute(ACK, params)


def tick(resources: Resources, release: str) -> None:
    with resources.db.begin() as conn:
        release_inactive(conn)
    process_jobs(resources)
    resources.cache.set(resources.heartbeat, release, ex=10)
    HEARTBEAT_FILE.touch()


def run() -> None:
    settings = RuntimeSettings()
    logging.basicConfig(level=settings.log_level)
    stop = Event()

    def shutdown(_signum: int, _frame: Any) -> None:
        stop.set()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    with connect(settings, worker=True) as resources:
        LOG.info("Worker started")
        next_cleanup = 0.0
        while not stop.is_set():
            try:
                tick(resources, settings.release_sha)
                if time.monotonic() >= next_cleanup:
                    with resources.db.begin() as conn:
                        conn.execute(text("SELECT fitduel.prune_guests()"))
                    next_cleanup = time.monotonic() + 60
            except (SQLAlchemyError, RedisError) as exc:
                LOG.warning("Dependency unavailable (%s), retrying", type(exc).__name__)
            stop.wait(1)


if __name__ == "__main__":
    run()
