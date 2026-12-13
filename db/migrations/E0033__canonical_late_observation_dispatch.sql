ALTER TABLE classifier_late_input ADD COLUMN canonical_dispatched BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX classifier_late_input_canonical_pending ON classifier_late_input(task_id, received_at, event_id)
    WHERE NOT canonical_dispatched;

DO $$ BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'supervisor_sink') THEN
        GRANT SELECT, UPDATE (canonical_dispatched) ON classifier_late_input TO supervisor_sink;
    END IF;
END $$;
