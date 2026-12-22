CREATE TABLE IF NOT EXISTS classifier_late_input (
    task_id text NOT NULL,
    event_id text NOT NULL,
    channel text NOT NULL,
    time_ms bigint NOT NULL,
    value double precision NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (task_id, event_id)
);

CREATE INDEX IF NOT EXISTS classifier_late_input_time ON classifier_late_input(task_id, time_ms);
