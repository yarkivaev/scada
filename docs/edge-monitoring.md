# Edge monitoring artifacts

Import the generator from the released package. The call does not contact a cluster, register rules or send notifications.

```js
import { monitoring } from '@yarkivaev/scada/monitoring';
const { dashboards, rules } = monitoring({
    id: 'mill', datasource: 'prometheus', basePath: '/grafana',
    nodes: ['north', 'south'], voters: ['north', 'south', 'witness'],
    devices: ['station-1'], machines: ['press'],
    freshness: 90, lag: 128, recovery: 7200
});
```

Provision each dashboard as a separate Grafana JSON document. Reserve the UIDs derived from the installation id before import. Remove only those documents to roll back. Use the actual data source UID. Set basePath to the local Grafana URL prefix or omit it for the root. Each installation needs a scoped data source or globally unique inventory labels. Use node exporter instance identifiers for nodes and RabbitMQ edge_id labels for edgeIds if those differ. Use control member names for voters. The node inventory is independent of successful scrapes.

The rules object is a Prometheus rule file. Keep it out of active rule directories until a dedicated test receiver or explicit drop route for delivery=shadow is verified. Labels alone do not suppress notifications. Compare against existing rules and choose a single owner before activation. Avoid duplicate alert delivery. The overview counts recent observations. An unavailable panel or unobserved stage cannot establish functional health.

The control collector accepts a read-only request function for the maintenance status and metrics endpoints, a per-cluster Map for successful timestamps, and a Raft lag limit. Keep maintenance credentials outside the collector. The observed healthy count is not proof of successful writes.

Opt into domains only when journal targets have been commissioned. Select routes and site for assigned replication paths only. An idle transport need not have a receipt. Missing series are unknown. The pending packet size in JSON is not a storage estimate. A queue may contain retained history. Never compare offsets across generations. The disk estimate assumes a 10% reserve and a positive net consumption over the last hour. Validate the recovery horizon in seconds for each installation.
