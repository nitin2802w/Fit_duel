"""Platform bootstrap only. Player and session tables belong to FD-05."""

from alembic import op

revision = "0001_platform"
down_revision = None


def upgrade() -> None:
    op.execute("CREATE SCHEMA fitduel")
    op.execute("""
        CREATE TABLE fitduel.rulesets (
            id uuid PRIMARY KEY,
            exercise text NOT NULL,
            version integer NOT NULL CHECK (version > 0),
            duration_ms integer NOT NULL CHECK (duration_ms > 0),
            prep_ms integer NOT NULL CHECK (prep_ms > 0),
            countdown_ms integer NOT NULL CHECK (countdown_ms > 0),
            grace_ms integer NOT NULL CHECK (grace_ms >= 0),
            limits jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
            engine_hash text NOT NULL,
            model_hash text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (exercise, version)
        )
    """)
    op.execute("""
        CREATE TABLE fitduel.outbox (
            id uuid PRIMARY KEY,
            topic text NOT NULL,
            aggregate_id uuid NOT NULL,
            revision bigint NOT NULL,
            payload jsonb NOT NULL,
            attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            available_at timestamptz NOT NULL DEFAULT now(),
            lease_until timestamptz,
            sent_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (topic, aggregate_id, revision)
        )
    """)
    op.execute("CREATE INDEX unsent ON fitduel.outbox (available_at) WHERE sent_at IS NULL")
    op.execute("GRANT USAGE ON SCHEMA fitduel TO fitduel_app")
    op.execute("GRANT SELECT ON fitduel.rulesets, fitduel.outbox TO fitduel_app")
    op.execute("""
        GRANT UPDATE (attempts, available_at, lease_until, sent_at)
        ON fitduel.outbox TO fitduel_app
    """)


def downgrade() -> None:
    op.execute("DROP TABLE fitduel.outbox")
    op.execute("DROP TABLE fitduel.rulesets")
    op.execute("DROP SCHEMA fitduel")
