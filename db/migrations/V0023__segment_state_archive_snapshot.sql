ALTER TABLE segment_state_archive_cursors
    ADD COLUMN snapshot_position BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN snapshot_source TEXT,
    ADD COLUMN snapshot_digest TEXT,
    ADD CHECK (snapshot_position >= 0 AND snapshot_position <= position),
    ADD CHECK ((snapshot_position = 0 AND snapshot_source IS NULL AND snapshot_digest IS NULL) OR
        (snapshot_position > 0 AND snapshot_source IS NOT NULL AND snapshot_digest IS NOT NULL));
