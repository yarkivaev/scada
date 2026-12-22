ALTER TABLE classifier_generation ADD COLUMN IF NOT EXISTS applied_generation bigint NOT NULL DEFAULT 0;
