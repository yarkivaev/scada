CREATE TABLE segment_command_batches (
    token UUID PRIMARY KEY,
    target_root TEXT NOT NULL
);

CREATE TABLE segment_command_records (
    entry_key TEXT PRIMARY KEY,
    payload BYTEA NOT NULL,
    digest TEXT NOT NULL
);
