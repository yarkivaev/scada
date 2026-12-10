CREATE TABLE segment_state_archive_inbox (
    target_id TEXT NOT NULL REFERENCES segment_state_archive_cursors(target_id),
    position BIGINT NOT NULL CHECK (position > 0),
    command_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    event JSONB NOT NULL,
    PRIMARY KEY (target_id, position),
    UNIQUE (target_id, command_id)
);

DO $$ BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'supervisor_sink') THEN
        GRANT SELECT, INSERT, DELETE ON segment_state_archive_inbox TO supervisor_sink;
    END IF;
END $$;
