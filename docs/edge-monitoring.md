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

## Functional observations

Set COLLECTOR_MONITORING=true only for collectors whose health listener is restricted to trusted scrapers. GET /metrics returns the task read and delivery timestamps already present in the collector runtime and aggregate spool gauges. The endpoint does not refresh the timestamps. Read and lastAccept currently share one source event. Neither proves a remote write. Do not expose the existing health listener outside the monitoring boundary.

Use the same stage inventory for rules and for the application. Pass stages into monitoring together with the machines list. A sample is a full snapshot, including an observedMs from the actual observation and successMs from the last verified outcome. Do not use the HTTP request time as the observation.

```js
import { stageObservations } from '@yarkivaev/scada/monitoring';
const stages = [
    { machine: 'press', stage: 'read', budgetSeconds: 30 },
    { machine: 'press', stage: 'input', mode: 'pending', budgetSeconds: 15 }
];
const samples = stageObservations(stages);
samples.observe('press', 'read', { observedMs: 4000, successMs: 3000 });
samples.observe('press', 'input', { observedMs: 4000, pending: 1, oldestMs: 1500 });
const prometheusText = samples.render();
```

Use periodic mode only for an expected recurring success. For input, pending counts operations without a verified outcome. Zero pending needs explicit evidence. Retain integrity faults at the source until reconciled. An empty registry or missing age is not a successful operation. Scope each series to one active producer per stage. Keep standby and replay observations separate.

### Grafana incident rules

Use `grafanaIncidents(profile, { observers: ['local', 'remote'], origin: 'https://metrics.example' })`
for a Grafana file provisioning group. Render as YAML or JSON, escaping Grafana label templates
if a second templating engine is involved. Default output is paused. Supply the boolean
`live: true` only after validating the destination, inventory, existing silences and duplicate delivery.
Keep a stable installation id. Group by installation and incident and continue to the operational receiver.

Only listed voters count, once each. Loss of observation can prevent quorum confirmation even when
writes work. Disk checks cover the root mount only. A terminal requires a stale application report
and full loss from both named observers. Missing observers require independent monitoring.
Inspect the profile's shadow rules for missing series. Last state retention cannot detect loss of Grafana.

The file templates use the Grafana root label map to preserve the object identity through provisioning.
Enable journal freshness checks only by listing both `journalInstances` and `domains`.
Each listed instance must report each named domain. A failed checkpoint read, missing series, future
timestamp or expired snapshot results in a shadow warning. Keep an intentionally closed export out
of the receipt checks. A journal revision can be a local export counter, not a document version.

### Signal coverage

An optional `coverage` list adds a native Grafana alert list for the installation's live Edge P1 instances and named groups of instant observations. It creates no notification policies or additional scrapes.

```json
{"coverage":[{"view":"paths","title":"Terminal signals","items":[
  {"name":"Station 1","metric":"tablet_ui_responsive","labels":{"device":"station-1"}},
  {"name":"New sender","planned":true,"labels":{"job":"sender","instance":"sender:9818"}}
]}]}
```

Use overview, paths or resources. Keep labels specific to one expected target. Use at most 12 groups of 12 named items. Active signals must be binary (default metric up). Every returned sample must be fresh and equal to one. Missing, stale or future timestamps give unknown. A planned target stays disconnected until admitted in the profile and unexpected visibility is flagged. Sample freshness measures the age of the Prometheus sample. For cached readings and actual processing progress use stage timestamps and budgets. An exporter responding successfully does not establish end-to-end health.

### Central receiver

An optional dedicated namespace adds pod readiness, restarts, RSS, CPU, remaining space and an hourly trend to Resources. Select only mounted claims. The desired warning and critical percentages apply to the fraction unavailable to the workload, including reserved space.

```json
{"central":{"namespace":"receiver","volumes":[{"claim":"data-0","warning":60,"critical":75}]}}
```

Use kube-state-metrics, kubelet volume stats under kubernetes-nodes and cAdvisor under kubernetes-nodes-cadvisor. Missing volume samples have a separate shadow rule. The warning calls for review of new admissions. The critical Grafana incident requires explicit live activation. Neither changes traffic. Check consumer acknowledgements separately before declaring recovery.
