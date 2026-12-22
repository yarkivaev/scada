ALTER TABLE history_classifiers
    ADD COLUMN IF NOT EXISTS previous_classifier_key TEXT,
    ADD COLUMN IF NOT EXISTS transition_work_id UUID,
    ADD COLUMN IF NOT EXISTS transition_from_ms BIGINT,
    ADD COLUMN IF NOT EXISTS transition_until_ms BIGINT;
