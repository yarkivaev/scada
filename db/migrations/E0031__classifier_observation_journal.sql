CREATE TABLE classifier_observation_journal (
    task_id text NOT NULL,
    event_id text NOT NULL,
    channel text NOT NULL,
    time_ms bigint NOT NULL,
    value double precision NOT NULL,
    rules text NOT NULL,
    pending boolean NOT NULL,
    next_attempt timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (task_id, time_ms, channel),
    UNIQUE (task_id, event_id)
);

CREATE INDEX classifier_observation_pending
    ON classifier_observation_journal (task_id, rules, next_attempt, time_ms) WHERE pending;

CREATE TABLE classifier_repair_outbox (
    task_id text PRIMARY KEY,
    repair_id text NOT NULL,
    output_id text NOT NULL,
    rules text NOT NULL,
    from_ms bigint NOT NULL,
    until_ms bigint NOT NULL,
    command text NOT NULL,
    next_attempt timestamptz NOT NULL DEFAULT now()
);
