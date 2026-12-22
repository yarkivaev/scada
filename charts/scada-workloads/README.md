# SCADA workload templates

`scada-workloads` is a Helm library included in the SCADA npm package. Add it as a
dependency of the application chart, and call the named templates from the
application chart's resource files. A chart in `charts/example` can resolve it
from its installed SCADA package.

```yaml
dependencies:
  - name: scada-workloads
    version: 0.1.0
    repository: file://../../node_modules/@yarkivaev/scada/charts/scada-workloads
```

Use `helm dependency update` to generate the initial lock and
`helm dependency build --skip-refresh` to prepare dependencies from the lock.
For example, an application can render its processor Deployment with this
definition in `templates/processor.yaml`.

```gotemplate
{{- include "scada.workloads.supervisor" (dict "release" .Release "values" .Values) }}
```

Supply the application image, HOCON configuration, runtime environment, Secret
references, resource budgets and mount settings from the calling chart. The
application also chooses which templates to call and the resource names and
selectors used to adopt existing workloads.

| Template | Workloads |
| --- | --- |
| `scada.workloads.etcdMember` | TLS etcd StatefulSet and Service |
| `scada.workloads.controller` | Controller Deployment with optional application-provided environment and volumes |
| `scada.workloads.controlAgent` | Autonomous collector Deployment |
| `scada.workloads.historyReceiver` | History receiver Deployment and Service |
| `scada.workloads.historyMaintenance` | Scheduled history purge |
| `scada.workloads.collector` | Collector Deployment and health Service |
| `scada.workloads.siteServer` | Site Deployment, internal Service, and optional application-selected NodePort number |
| `scada.workloads.supervisor` | Processor Deployment and optional ConfigMap using the release name |
| `scada.workloads.supervisorHistory` | History configuration overlay |
| `scada.workloads.reserveSupervisor` | Processor Deployment with health probes and a mounted configuration |
| `scada.workloads.journalSupervisor` | Processor with a persistent journal and optional application-supplied environment |
| `scada.workloads.postgresRole` | PostgreSQL role bootstrap Job |
| `scada.workloads.telemetry` | ClickHouse, telemetry ingester, and schema Job |

The SCADA application chart in `charts/scada` can be rendered directly.

### Per-voter resources

A control node may declare an optional `etcd` map. The deployment plan selects its
`resources` in place of the shared member budget only for that voter. The chart
reads positive integer `goMemoryLimitMiB`, `goMaxProcs` and `snapshotCount` fields
from `member.etcd`. Omitted settings add no environment variable or argument.
Use a Go memory target below the container limit to leave space for mapped files.
