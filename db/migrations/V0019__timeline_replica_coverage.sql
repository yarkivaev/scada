CREATE TABLE timeline_replica_coverage (
    machine TEXT NOT NULL,
    origin UUID NOT NULL,
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL CHECK (end_time > start_time),
    position BIGINT NOT NULL,
    PRIMARY KEY (machine, origin, start_time, end_time)
);

CREATE INDEX timeline_replica_coverage_end ON timeline_replica_coverage(machine, origin, end_time);

DO $$ BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'supervisor_sink') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON timeline_replica_coverage TO supervisor_sink;
    END IF;
END $$;
