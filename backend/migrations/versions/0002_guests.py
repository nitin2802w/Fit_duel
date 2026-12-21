"""Guest identities, policy acknowledgements, credential digests and activity reservations."""

from alembic import op

revision = "0002_guests"
down_revision = "0001_platform"


def upgrade() -> None:
    op.execute("""
        CREATE TABLE fitduel.users (
            id uuid PRIMARY KEY,
            kind text NOT NULL CHECK (kind IN ('guest','member')),
            status text NOT NULL CHECK (status IN ('active','suspended','deleted')),
            expires_at timestamptz,
            deleted_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now(),
            CHECK (kind <> 'guest' OR expires_at IS NOT NULL)
        )
    """)
    op.execute("CREATE INDEX guest_gc ON fitduel.users (expires_at) WHERE kind='guest'")
    op.execute("""
        CREATE TABLE fitduel.profiles (
            user_id uuid PRIMARY KEY REFERENCES fitduel.users ON DELETE CASCADE,
            handle text NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9_]{3,20}$'),
            avatar_key text NOT NULL,
            country text CHECK (country ~ '^[A-Z]{2}$'),
            listed boolean NOT NULL DEFAULT false,
            updated_at timestamptz NOT NULL DEFAULT now()
        )
    """)
    op.execute("""
        CREATE TABLE fitduel.sessions (
            id uuid PRIMARY KEY,
            user_id uuid NOT NULL REFERENCES fitduel.users ON DELETE CASCADE,
            token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
            csrf_hash text NOT NULL CHECK (csrf_hash ~ '^[0-9a-f]{64}$'),
            expires_at timestamptz NOT NULL,
            revoked_at timestamptz,
            last_seen_at timestamptz NOT NULL DEFAULT now(),
            created_at timestamptz NOT NULL DEFAULT now(),
            CHECK (expires_at > created_at)
        )
    """)
    op.execute("CREATE INDEX sessions_owner ON fitduel.sessions (user_id, expires_at)")
    op.execute("""
        CREATE TABLE fitduel.acceptances (
            user_id uuid NOT NULL REFERENCES fitduel.users ON DELETE CASCADE,
            policy text NOT NULL,
            version text NOT NULL,
            accepted_at timestamptz NOT NULL DEFAULT now(),
            withdrawn_at timestamptz,
            PRIMARY KEY (user_id, policy, version, accepted_at)
        )
    """)
    op.execute("""
        CREATE TABLE fitduel.idempotency (
            user_id uuid NOT NULL REFERENCES fitduel.users ON DELETE CASCADE,
            operation text NOT NULL,
            request_key uuid NOT NULL,
            body_hash text NOT NULL,
            response_code integer NOT NULL CHECK (response_code BETWEEN 200 AND 599),
            resource_id uuid,
            expires_at timestamptz NOT NULL,
            PRIMARY KEY (user_id, operation, request_key)
        )
    """)
    op.execute("CREATE INDEX idem_exp ON fitduel.idempotency (expires_at)")
    # A guest has no actor ID before creation. Deduplicate concurrent first requests too.
    op.execute("""
        CREATE UNIQUE INDEX guest_creation_key ON fitduel.idempotency (request_key)
        WHERE operation='guest.create'
    """)
    op.execute("""
        CREATE TABLE fitduel.audit_log (
            id uuid PRIMARY KEY,
            actor_id uuid REFERENCES fitduel.users ON DELETE SET NULL,
            action text NOT NULL,
            target_type text NOT NULL,
            target_id uuid NOT NULL,
            request_id uuid NOT NULL,
            reason text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now()
        )
    """)
    op.execute("CREATE INDEX audit_lookup ON fitduel.audit_log (target_type,target_id,created_at)")
    # Only the owner can insert reservations until the room, queue and player
    # migrations add their target FKs and ownership checks.
    op.execute("""
        CREATE TABLE fitduel.activities (
            user_id uuid PRIMARY KEY REFERENCES fitduel.users,
            room_id uuid,
            ticket_id uuid,
            match_id uuid,
            created_at timestamptz NOT NULL DEFAULT now(),
            CHECK (num_nonnulls(room_id,ticket_id,match_id)=1)
        )
    """)
    op.execute("""
        GRANT SELECT ON fitduel.users, fitduel.profiles, fitduel.sessions,
            fitduel.acceptances, fitduel.idempotency, fitduel.activities TO fitduel_app
    """)
    op.execute("""
        GRANT INSERT ON fitduel.users, fitduel.profiles, fitduel.sessions,
            fitduel.acceptances, fitduel.idempotency, fitduel.audit_log TO fitduel_app
    """)
    op.execute("GRANT UPDATE (revoked_at, last_seen_at) ON fitduel.sessions TO fitduel_app")
    # The worker can only purge expired, unreserved guests. Never grant it general DELETE.
    op.execute("""
        CREATE FUNCTION fitduel.prune_guests() RETURNS void
        LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
            DELETE FROM fitduel.users WHERE id IN (
                SELECT u.id FROM fitduel.users u
                WHERE u.kind='guest' AND u.expires_at <= now()
                  AND NOT EXISTS (SELECT 1 FROM fitduel.activities a WHERE a.user_id=u.id)
                ORDER BY u.expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
            );
            DELETE FROM fitduel.audit_log WHERE created_at < now() - interval '180 days';
        $$
    """)
    op.execute("REVOKE ALL ON FUNCTION fitduel.prune_guests() FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION fitduel.prune_guests() TO fitduel_app")


def downgrade() -> None:
    op.execute("DROP FUNCTION fitduel.prune_guests()")
    for table in ("activities", "audit_log", "idempotency", "acceptances", "sessions", "profiles", "users"):
        op.execute(f"DROP TABLE fitduel.{table}")
