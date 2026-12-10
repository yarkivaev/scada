CREATE TABLE segment_state_archive_cursors (
    target_id TEXT PRIMARY KEY,
    position BIGINT NOT NULL CHECK (position >= 0)
);

CREATE TABLE segment_state_archive_journal (
    target_id TEXT NOT NULL REFERENCES segment_state_archive_cursors(target_id),
    position BIGINT NOT NULL CHECK (position > 0),
    command_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    event JSONB NOT NULL,
    PRIMARY KEY (target_id, position),
    UNIQUE (target_id, command_id)
);

CREATE TABLE segment_state_archive_segments (
    target_id TEXT NOT NULL REFERENCES segment_state_archive_cursors(target_id),
    segment_id TEXT NOT NULL,
    start_time BIGINT NOT NULL,
    end_time BIGINT CHECK (end_time IS NULL OR end_time > start_time),
    retired BOOLEAN NOT NULL,
    document JSONB NOT NULL,
    PRIMARY KEY (target_id, segment_id)
);

CREATE INDEX segment_state_archive_segment_time
    ON segment_state_archive_segments(target_id, start_time) WHERE NOT retired;

CREATE TABLE segment_state_archive_markup (
    target_id TEXT NOT NULL,
    annotation_id TEXT NOT NULL,
    segment_id TEXT NOT NULL,
    document JSONB NOT NULL,
    PRIMARY KEY (target_id, annotation_id),
    FOREIGN KEY (target_id, segment_id) REFERENCES segment_state_archive_segments(target_id, segment_id)
);

CREATE INDEX segment_state_archive_markup_segment ON segment_state_archive_markup(target_id, segment_id);

DO $$ BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'supervisor_sink') THEN
        GRANT SELECT, INSERT, UPDATE ON segment_state_archive_cursors, segment_state_archive_segments,
            segment_state_archive_markup TO supervisor_sink;
        GRANT SELECT, INSERT ON segment_state_archive_journal TO supervisor_sink;
    END IF;
END $$;
