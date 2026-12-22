ALTER TABLE segment_state_archive_inbox ADD COLUMN projection_error TEXT
    CHECK (projection_error IN ('ARCHIVE_MARKUP_SEGMENT_MISSING', 'ARCHIVE_SEGMENT_RANGE_INVALID'));

DO $$ BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'supervisor_sink') THEN
        GRANT UPDATE (projection_error) ON segment_state_archive_inbox TO supervisor_sink;
    END IF;
END $$;
