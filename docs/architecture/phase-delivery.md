# Confirmed phase delivery

The `@yarkivaev/scada/segment-state` entry point exposes signed phase delivery
for ordered timeline replicas. Applications choose the stream, exchange,
allowed targets and trusted keys. No transport or placement is enabled by import.

- `signedPhaseRelay({ channel, scope, signer, lease, replica, cursor, sink, receipt })`
  returns a bounded relay pass. The channel contains `stream` and `exchange`.
  The scope binds `targetId`, `generation`, `holderId`, a positive `epoch` and
  the approved initial `baseline`. Authorize the target before opening a relay.
- `replica.readTarget(targetId)` supplies the committed revision and time index.
  `replica.readChange(targetId, position)` supplies exactly one immutable change.
  Use a generation-specific replica. A missing position stops the relay.
- `cursor.load(scope)` returns the last confirmed position. The cursor must
  atomically compare the grant and previous position in
  `cursor.advance(scope, previous, next)`. A false result causes a reload.
- `lease(scope)` must return true before sending and again before advancing.
  `sink.write([message])` must wait for persistent broker confirmation.
  `receipt(eventId)` must return the exact committed projection receipt with
  eventId, position and JSON digest of the change. Retry the same pass after
  a lost reply. The destination must deduplicate by event ID and verify digest.
- `phaseExport` takes the same settings with a dedicated SQLite `db` instead of
  a cursor. It reserves a digest before sending one change per pass. Preserve
  the database across restarts and do not reuse it for a different grant.
- `verifiedPhase(stream, trusted, record)` checks the signature, role, target,
  epoch, generation and event ID. Enforce the application's target allowlist
  before projecting. `phaseDecision(replica, scope, position)` additionally
  verifies a command receipt before returning audit annotations.

## Transactional stream projection

`pgStreamProjection(settings, project)` uses a PostgreSQL pool and the
`rabbitStreamReplay` contract. Supply `pool`, `stream`, `incarnation`, `url`,
`replay` and optional `brokerTLS` and `signal`. Provide two storage functions
bound to a single consumer and stream.

- `load(client, lock)` reads the cursor, using a row lock when requested.
  Return incarnation, a decimal string offset and a stable eventId.
  Both offset and eventId are null for an initialized empty cursor.
- `save(client, row)` stores the new anchor and returns the affected row count.

`project(client, row)` must use the supplied transaction. A replay can skip
physical offsets, but cannot pass a stale cursor or change incarnation.
The broker may acknowledge only after the apply callback resolves.
