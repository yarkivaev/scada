-- The physical rows remain compatible with existing history readers. Updating
-- a boundary moves the binding, removing a row invalidates its identifier.
CREATE TABLE phase_identity (
    machine text NOT NULL,
    kind text NOT NULL CHECK (kind='phase'),
    start_time timestamptz NOT NULL,
    name text NOT NULL,
    segment_id uuid NOT NULL UNIQUE,
    PRIMARY KEY (machine,kind,start_time),
    FOREIGN KEY (machine,kind,start_time) REFERENCES segments(machine,kind,start_time)
        ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE TABLE phase_edit_receipt (
    machine text NOT NULL,
    command_id uuid NOT NULL,
    segment_id uuid NOT NULL,
    fingerprint text NOT NULL,
    decision jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (machine,command_id)
);
CREATE INDEX phase_edit_history ON phase_edit_receipt(machine,segment_id,created_at);
