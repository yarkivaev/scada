# Fleet integration

Import the SCADA adapter from `@yarkivaev/scada/fleet`. Supply a validated
catalog and a node map of pinned workloads to `fleetPlan`. Keep the namespace
allowlist, voter inventory, cluster identity, installation-specific backup
label prefix and migration lock name in the application.

The shared agent runs the Fleet reconciliation loop against the existing
Control v1 snapshot and report schema. The Control store reads desired,
turn, assignments and collector reports in one transaction. It preserves
gzip, revision hashing, lease fencing and report generations for mixed
versions. A pending application change additionally needs current collector
evidence and a healthy voter majority. Keep telemetry outside Control etcd.

Use `authorized` around the Kubernetes adapter to check the same permissions
as bootstrap on each pass. A missing grant produces InsufficientPermissions.
The embedded controller checks its own deployment but replacement of its
executable requires the explicit controller release path with rollback.
The standalone Fleet installer manages a different identity and storage
format. Never point it at the Control v1 prefix.

`fleetBundle({ cluster, voters, prefix })` includes the pinned Fleet modules
needed by deployed controller images. No package installation is required
on the node. Roll back by restoring the prior immutable bundle and image.

## Operator commands and observations

Use `fleetCommand(args, { compile, file, policy, acceptsNode }, env)` from the
plant CLI. The application supplies its compiler, bootstrap file, rollout
policy and node allowlist. Commands validate arguments before opening Control.
`preview FILE` returns a revision and inventory summary. `preview FILE --policy NODE`
projects existing workloads into a Fleet allowlist without creation permission.
This preview does not grant access. The agent checks its actual roles during
reconciliation. The installation still owns the credentials and release decision.

For read-only coverage, pass `streamCoverage(plan, view, filter, now)` a plan
with a revision and an array of streams, and one snapshot from `store(call).read()`.
Each stream has a logical stream name, an eligible node list, maintenance nodes,
a required copy count and a compiled taskId. Use null taskId for externally
scheduled readers. Match the revision, catalog version, epoch, assignment and
task generations before counting a distinct node. A stale report or absent view
has unknown coverage. The result excludes task specifications and error text.

`siteReadings(report, origin, readingScope)` accepts a trusted HTTPS origin
and a function returning `{ machine, keys }` for a logical stream. It samples
the Site state once per machine and returns missing keys and timestamp bounds.
No Control credentials are forwarded. Task delivery time and Site readings do
not certify Central persistence. No observation is written back to Control.
