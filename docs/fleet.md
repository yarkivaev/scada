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
