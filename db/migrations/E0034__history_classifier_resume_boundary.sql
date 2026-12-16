ALTER TABLE history_classifiers
    ADD COLUMN IF NOT EXISTS resume_after_ms BIGINT;
