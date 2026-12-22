CREATE TABLE IF NOT EXISTS broker_event_receipts (
    stream text NOT NULL,
    event_id text NOT NULL,
    fingerprint text NOT NULL,
    PRIMARY KEY (stream, event_id)
);

GRANT SELECT, INSERT ON broker_event_receipts TO supervisor_sink;
