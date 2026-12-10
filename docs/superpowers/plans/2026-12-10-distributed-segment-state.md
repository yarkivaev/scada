# Distributed segment state implementation plan

> Use test-driven development for changed behavior. Run the fast target locally and run full verification from the exact committed tree on the GitLab VM.

**Goal**
One versioned write path for segments and annotations, with stable segment IDs and recoverable leadership per target.

**Architecture**
A separate edge-local quorum owns each target's timeline state. Central consumes immutable committed changes and can propose a correction for requests beyond edge context. The control plane prepares transport without sharing its state store with the segment ledger.

**Spec**
Distributed SCADA segmentation design and its 44 scenario acceptance matrix, plus the Supervisor handoff acceptance case below.

## Global constraints

- Keep Supervisor 2.0.98 compatible during migration and preserve previously assigned IDs on rollback.
- Local verification uses `make test-fast`. Full verification uses `make test-deep` on the GitLab VM. Production deployment is outside scope.
- Core owns storage and protocols. Sokol owns plant wiring, sources, selection rules and commissioning settings.

## Implementation order

1. Add an etcd authority port and command handler in Core. Verify stable ID through start changes, whole-target compare-and-set, receipt deduplication, stale leader rejection and atomic journal/checkpoint writes. Test the gateway contract against real etcd on the dedicated VM.
2. Extend edge and central live/history adapters to use the command path and canonical IDs. Reuse legacy phase coverage reconciliation for mixed-format replication. Verify closed coverage, archive outside coverage and preservation of reasons.
3. Route historical work beyond edge context to central with durable requests and idempotent responses. Commit central proposals through the target authority. Test retries across an outage and commit rejection after a competing edit.
4. Add one Sokol IChT target with stable IDs across legacy Supervisor ingest, operator edits and views, and one dependent cycle calculation. Verify updates after resynchronization and rollback preserving identity.
5. Move the IChT-2 broker classifier task with its open phase. The control plane assigns the host, RabbitMQ routes and owner generation. Preserve the Stream Worker task identity across hosts and persist the input position, tape and open phase, and pending output IDs in the separate edge segment-state etcd. The assigned generation and per-process claim fence writes in the checkpoint transaction. Preserve ACK ordering and, on a successor, drain the durable pending outputs before consuming new input. PostgreSQL stays on the archive and projection paths.
6. Run the exact-commit verification gates for Core and Sokol, integrate safely and prepare a disabled production canary configuration and rollback. Check deployment workflow rules before integrating.

## Review focus

- A timed-out successful commit is retried after the issuing lease expires.
- A new interval is inserted while correction is in progress for that target.
- An archive replica misses ordered transactions during a leadership change.
- Edge is disconnected from central when it sees an older reading or annotation request.
- A legacy adapter receives an old segment start after the canonical segment extended backwards.

## Supervisor handoff acceptance

Use the isolated GitLab VM broker, separate control and segment-state etcd,
and two Supervisor instances with different owner generations. Open a phase on
the first instance, confirm that part of its input has been ACKed, and stop it
without closing the phase. Assign the next generation and continue the same
phase on the second instance. Verify the original start and segment ID,
rejection of a late checkpoint write from the old process, and one canonical
result after repeating delivery and publication. Repeat across the interval
between the durable output write and its publication receipt. Neither
Supervisor instance may use a PostgreSQL lease or checkpoint in this case.
