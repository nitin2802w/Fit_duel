"""Private lobby transitions, shared by requests and the cleanup worker."""

from uuid import UUID

from sqlalchemy import Connection, text

from app.sessions import IDLE_SECONDS, POLICY


def lock_users(db: Connection, *users: UUID) -> None:
    # Empty activity slots have no row to lock. Always lock both identities
    # in the same order before changing a room, including concurrent joins.
    for user in sorted(set(users)):
        db.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:id, 7))"), {"id": str(user)})


_ELIGIBLE = """
    SELECT u.id FROM fitduel.users u
    WHERE u.id IN (r.host_id,r.guest_id)
      AND u.kind='guest' AND u.status='active' AND u.deleted_at IS NULL
      AND u.expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM fitduel.acceptances a WHERE a.user_id=u.id
                  AND a.policy='guest' AND a.version=:policy AND a.withdrawn_at IS NULL)
      AND EXISTS (SELECT 1 FROM fitduel.sessions s WHERE s.user_id=u.id AND s.revoked_at IS NULL
                  AND s.expires_at > clock_timestamp()
                  AND s.last_seen_at + make_interval(secs => :idle) > clock_timestamp())
"""


def release_inactive(db: Connection, user: UUID | None = None) -> None:
    # Sweep in small batches. HTTP reads also check their own deadline so
    # a stopped worker never extends a code or a preparation window.
    scope = "AND :uid IN (r.host_id,r.guest_id)" if user else ""
    skip = "" if user else "SKIP LOCKED"
    db.execute(text(f"""
        WITH due AS (
            SELECT r.id, CASE
                WHEN r.status='open' AND r.expires_at <= clock_timestamp() THEN 'expired'
                WHEN r.status='paired' AND m.deadline_at <= clock_timestamp() THEN 'timeout'
                ELSE 'session_ended' END AS reason
            FROM fitduel.rooms r LEFT JOIN fitduel.matches m ON m.room_id=r.id
            WHERE r.status IN ('open','paired') {scope}
              AND ((r.status='open' AND r.expires_at <= clock_timestamp())
                OR (r.status='paired' AND m.deadline_at <= clock_timestamp())
                OR (SELECT count(*) FROM ({_ELIGIBLE}) eligible)
                   < CASE WHEN r.status='paired' THEN 2 ELSE 1 END)
            ORDER BY r.id LIMIT 100 FOR UPDATE OF r {skip}
        )
        UPDATE fitduel.rooms r SET status=CASE WHEN due.reason='expired' THEN 'expired' ELSE 'closed' END,
               closed_at=clock_timestamp(),close_reason=due.reason,revision=r.revision+1
        FROM due WHERE r.id=due.id
    """), {"uid": user, "idle": IDLE_SECONDS, "policy": POLICY})


def close_for_logout(db: Connection, user: UUID) -> None:
    lock_users(db, user)
    db.execute(text("""
        UPDATE fitduel.rooms SET status='closed',closed_at=clock_timestamp(),
               close_reason='session_ended',revision=revision+1
        WHERE status IN ('open','paired') AND :uid IN (host_id,guest_id)
    """), {"uid": user})
