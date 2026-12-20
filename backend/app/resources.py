from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass

from redis import Redis
from redis.backoff import NoBackoff
from redis.retry import Retry
from sqlalchemy import Engine, create_engine

from app.config import RuntimeSettings


@dataclass(frozen=True)
class Resources:
    db: Engine
    cache: Redis
    prefix: str

    @property
    def heartbeat(self) -> str:
        return f"{self.prefix}:worker:heartbeat"


@contextmanager
def connect(settings: RuntimeSettings, *, worker: bool = False) -> Iterator[Resources]:
    db = create_engine(
        settings.dsn(), pool_pre_ping=True, pool_size=5 if worker else 10, max_overflow=0,
        pool_timeout=2, connect_args={"connect_timeout": 2, "options": "-c statement_timeout=3000"},
        hide_parameters=True,
    )
    cache = Redis.from_url(
        settings.redis_url, decode_responses=True, socket_timeout=1, socket_connect_timeout=1,
        retry=Retry(NoBackoff(), 0),
    )
    try:
        yield Resources(db, cache, settings.prefix)
    finally:
        cache.close()
        db.dispose()
