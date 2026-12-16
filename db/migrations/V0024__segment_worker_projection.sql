-- A worker phase can project to several operator pieces. The last projected
-- start is deliberately not unique and must never be used as its identity.
CREATE TABLE segment_worker_projection (
    machine TEXT NOT NULL,
    kind TEXT NOT NULL,
    segment_id UUID NOT NULL,
    revision BIGINT NOT NULL CHECK (revision > 0),
    target_revision BIGINT NOT NULL CHECK (target_revision > 0),
    name TEXT NOT NULL,
    projected_start TIMESTAMPTZ NOT NULL,
    observed_end TIMESTAMPTZ NOT NULL,
    closed BOOLEAN NOT NULL,
    PRIMARY KEY (machine, kind, segment_id),
    CHECK (observed_end >= projected_start)
);
DO $$ BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'supervisor_sink') THEN
        GRANT SELECT, INSERT, UPDATE ON segment_worker_projection TO supervisor_sink;
    END IF;
END $$;
