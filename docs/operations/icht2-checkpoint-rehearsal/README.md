# IChT-2 Supervisor host handoff rehearsal

This overlay is for the isolated `scada-icht2-rehearsal` namespace. Use
`edge-icht-2-rehearsal` and `edge-icht-2-standby-rehearsal` as the two
control node IDs. Each controller manages the workload in its own Kubernetes
context. For two hosts in one context, use distinct Deployment names in the
rules and bind each Deployment and its gateway to the intended host.

For the same-host outage rehearsal, keep only `edge-icht-2-rehearsal` in
the group preference and in the local deployments. Start with a fresh
control prefix. The assignment stays with that node while it is offline,
and the worker resumes from its durable checkpoint when that node returns.

Replace the Supervisor image placeholder in `rules.json` and `supervisor.yaml` with the identical immutable
candidate Supervisor image reference, including the full SHA-256 digest.
Predeclare the namespace, Deployment, broker queues, the Supervisor config
map and its node-local checkpoint service. The Supervisor config selects
only `icht2` in broker mode. Both workloads consume one shared, durable
`scada.classify.icht2` queue on the same isolated broker endpoint and virtual
host, with a single active consumer. They publish to the same staged output
destination. Keep PostgreSQL local history and lease settings absent from
the ConfigMap, environment and any injected configuration.

The Supervisor Deployment on each host references that host's gateway token
from a Kubernetes Secret. Use distinct credentials and a host-local Service.
In `gateway.yaml`, set the exact candidate Sokol image with the checkpoint CLI
and matching Core, along with the host ID. The store Secret supplies isolated
`SCADA_ICHT2_REHEARSAL_CONTROL_ENDPOINTS` and
`SCADA_ICHT2_REHEARSAL_STATE_ENDPOINTS` and any credentials. Mount certificate
files separately if the etcd connection uses client TLS. Use the same worker target and its reserved
producer witness. Both gateways use the same segment-state etcd quorum, and
read fresh control state from the separate control etcd quorum. Set each
gateway's local node ID to exactly the corresponding controller node ID.
The gateway checks `classify-record.icht2` for `checkpointStore: edge-etcd`,
`active` and `generation` before granting or renewing a lease.

Mount the rendered `rules.json` with the controller reconciliation bundle.
Use a fresh isolated control prefix and have both controller nodes report
liveness. Start with deployment mutation disabled while checking the record
and gateway setup. With staging application enabled, a pending host stays at
zero replicas. Once the active assignment changes, the controller writes the
new generation before scaling the new host up, and scales the old deployment
down. The generation advances once per active change, including failback.
The shared queue retains unacknowledged deliveries across either move.

The checked-in deployment is a template. The exact candidate image, generated
IChT broker configuration, credentials, isolated broker and both etcd quorums
must be supplied by the rehearsal environment.
