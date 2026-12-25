"""Private guest rooms and the two reserved seats for preparation."""

from alembic import op

revision = "0003_rooms"
down_revision = "0002_guests"


def upgrade() -> None:
    op.execute("""
        CREATE TABLE fitduel.blocks (
            actor_id uuid NOT NULL REFERENCES fitduel.users ON DELETE CASCADE,
            target_id uuid NOT NULL REFERENCES fitduel.users ON DELETE CASCADE,
            created_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (actor_id, target_id),
            CHECK (actor_id <> target_id)
        )
    """)
    op.execute("""
        CREATE TABLE fitduel.rooms (
            id uuid PRIMARY KEY,
            ruleset_id uuid NOT NULL REFERENCES fitduel.rulesets,
            region text NOT NULL,
            host_id uuid NOT NULL REFERENCES fitduel.users ON DELETE CASCADE,
            guest_id uuid REFERENCES fitduel.users ON DELETE CASCADE,
            code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[a-f0-9]{64}$'),
            status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paired','closed','expired')),
            revision bigint NOT NULL DEFAULT 1,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '10 minutes',
            closed_at timestamptz,
            close_reason text,
            UNIQUE (id, host_id),
            CHECK (guest_id IS NULL OR guest_id <> host_id),
            CHECK (status <> 'open' OR guest_id IS NULL),
            CHECK (status <> 'paired' OR guest_id IS NOT NULL),
            CHECK ((status IN ('closed','expired')) = (closed_at IS NOT NULL))
        )
    """)
    op.execute("CREATE INDEX room_expiry ON fitduel.rooms (expires_at) WHERE status='open'")
    op.execute("""
        CREATE TABLE fitduel.matches (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            room_id uuid NOT NULL UNIQUE REFERENCES fitduel.rooms ON DELETE CASCADE,
            mode text NOT NULL DEFAULT 'private' CHECK (mode='private'),
            ruleset_id uuid NOT NULL REFERENCES fitduel.rulesets,
            region text NOT NULL,
            state text NOT NULL DEFAULT 'preparing' CHECK (state IN ('preparing','void')),
            revision bigint NOT NULL DEFAULT 1,
            deadline_at timestamptz NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            closed_at timestamptz,
            close_reason text,
            CHECK ((state='void') = (closed_at IS NOT NULL))
        )
    """)
    op.execute("CREATE INDEX preparation_due ON fitduel.matches (deadline_at) WHERE state='preparing'")
    op.execute("""
        CREATE TABLE fitduel.players (
            match_id uuid NOT NULL REFERENCES fitduel.matches ON DELETE CASCADE,
            user_id uuid NOT NULL REFERENCES fitduel.users ON DELETE CASCADE,
            seat integer NOT NULL CHECK (seat IN (1,2)),
            PRIMARY KEY (match_id, user_id),
            UNIQUE (match_id, seat)
        )
    """)
    op.execute("""
        ALTER TABLE fitduel.activities
            ADD CONSTRAINT room_owner FOREIGN KEY (room_id,user_id) REFERENCES fitduel.rooms(id,host_id),
            ADD CONSTRAINT match_seat FOREIGN KEY (match_id,user_id) REFERENCES fitduel.players(match_id,user_id)
    """)
    op.execute("CREATE INDEX active_match ON fitduel.activities (match_id)")
    # Keep unrestricted activity writes out of the runtime role. The room row is
    # the serialization point for a transition and all its dependent reservations.
    op.execute("""
        CREATE FUNCTION fitduel.room_transition() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        DECLARE mid uuid;
        BEGIN
            IF TG_OP = 'INSERT' THEN
                INSERT INTO fitduel.activities(user_id,room_id) VALUES (NEW.host_id,NEW.id);
            ELSIF OLD.status = 'open' AND NEW.status = 'paired' THEN
                INSERT INTO fitduel.matches(room_id,ruleset_id,region,deadline_at)
                    SELECT NEW.id,NEW.ruleset_id,NEW.region,
                           clock_timestamp() + prep_ms * interval '1 millisecond'
                    FROM fitduel.rulesets WHERE id=NEW.ruleset_id
                    RETURNING id INTO mid;
                INSERT INTO fitduel.players(match_id,user_id,seat)
                    VALUES (mid,NEW.host_id,1),(mid,NEW.guest_id,2);
                UPDATE fitduel.activities SET room_id=NULL,match_id=mid
                    WHERE user_id=NEW.host_id AND room_id=NEW.id;
                IF NOT FOUND THEN RAISE EXCEPTION 'Missing host reservation'; END IF;
                INSERT INTO fitduel.activities(user_id,match_id) VALUES (NEW.guest_id,mid);
            ELSIF OLD.status IN ('open','paired') AND NEW.status IN ('closed','expired') THEN
                UPDATE fitduel.matches SET state='void', revision=revision+1,
                    closed_at=NEW.closed_at,close_reason=NEW.close_reason
                    WHERE room_id=NEW.id AND state='preparing' RETURNING id INTO mid;
                DELETE FROM fitduel.activities WHERE room_id=NEW.id OR match_id=mid;
            ELSE
                RAISE EXCEPTION 'Invalid room transition';
            END IF;
            RETURN NULL;
        END $$
    """)
    op.execute("REVOKE ALL ON FUNCTION fitduel.room_transition() FROM PUBLIC")
    op.execute("""
        CREATE TRIGGER room_transition AFTER INSERT OR UPDATE OF status ON fitduel.rooms
        FOR EACH ROW EXECUTE FUNCTION fitduel.room_transition()
    """)
    op.execute("""
        GRANT SELECT ON fitduel.blocks,fitduel.rooms,fitduel.matches,fitduel.players TO fitduel_app
    """)
    op.execute("""
        GRANT INSERT (id,ruleset_id,region,host_id,code_hash),
              UPDATE (code_hash,guest_id,status,revision,closed_at,close_reason)
        ON fitduel.rooms TO fitduel_app
    """)


def downgrade() -> None:
    op.execute("DELETE FROM fitduel.activities WHERE room_id IS NOT NULL OR match_id IS NOT NULL")
    op.execute("DELETE FROM fitduel.idempotency WHERE operation LIKE 'room.%'")
    op.execute("DROP INDEX fitduel.active_match")
    op.execute("ALTER TABLE fitduel.activities DROP CONSTRAINT room_owner, DROP CONSTRAINT match_seat")
    op.execute("DROP TRIGGER room_transition ON fitduel.rooms")
    op.execute("DROP FUNCTION fitduel.room_transition()")
    for table in ("players", "matches", "rooms", "blocks"):
        op.execute(f"DROP TABLE fitduel.{table}")
