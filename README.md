# SCADA

`@yarkivaev/scada` provides the collector runtime, Scala stream processing, state sink and plant API for industrial monitoring.

- [Quick-start guide](docs/quick-start.md) — install the package and run a local API.
- [Documentation](docs/README.md) — installation, architecture, collection, operations and reference.

## Architecture

![A collector publishes readings to RabbitMQ. Stream processing classifies the readings into segments, the state sink writes to PostgreSQL, and the site exposes the plant API.](docs/architecture/diagrams/single-edge-site.svg)

- **Collect near the equipment.** `scada-collector` runs device and stream adapters and delivers readings to their configured destinations.
- **Process readings with plant rules.** [Stream processing](stream-processing/README.md) turns telemetry into timeline segments. The [state sink](docs/architecture/README.md#state-sink) persists segments, decisions and alerts, and the site API serves them to clients.
- **Keep plant state local.** An edge site can store its metrics and state in PostgreSQL. A central site can archive selected metrics from multiple edge sites in ClickHouse.
- **Manage placement separately.** Agents can run from local manifests. An optional `scada-controller` assigns work through etcd, and agents can continue running saved assignments during a control-plane outage.

For high availability, agents can run collector copies and Stream Worker candidates can share a writer lease. With timeline replication v2, live writes and historical corrections publish committed changes and deletions through a PostgreSQL outbox. See [High availability](docs/architecture/high-availability.md).

## Application runtime

A trusted application bundle can declare named services and jobs in a runtime YAML document. Run one declaration with `scada run --dsl runtime.yaml --service NAME` or `scada run --dsl runtime.yaml --job NAME`. Arguments after `--` are passed to the selected driver. Services and jobs have separate driver registries. The launcher executes one declaration per process.

```yaml
modules:
  - id: profile
    entry: ./extension.mjs
services:
  reader:
    driver: core/collector
    config:
      registry:
        $export: profile/collector-registry
jobs:
  verify:
    driver: core/telemetry
    config:
      command: backfill
      mode: verify
```

Module entries are local JS files relative to the declaring runtime document. The default extension export can contain `services`, `jobs`, and named `bindings`. Drivers accept `{ config, args, env, write, file }`. The `core` namespace is reserved for built-in drivers. Extension code runs in the service process with its permissions. Deploy only a bundle from a trusted publisher.

The release workflow publishes Node.js and JVM images and records their digests alongside the release revision. The Node image includes `scada-install-app URL SHA256 DESTINATION`, which verifies and extracts an application bundle for read-only mounting. The JVM image loads an optional profile JAR with the class named by `SCADA_RUNTIME_PROFILE`. The application selects compatible image and bundle digests in the deployment.

## Collection deployment DSL

A deployment document can declare equipment endpoints in `sources`, logical inputs in `streams`, and assignment policy in `controlPlane.readers`. Each reader refers to one stream through its key or to a list under `streams`. Its ordered `eligible` nodes and requested `copies` guide the controller. The `delivery` map names destinations by stream. Archive destinations can receive readings without joining the set of eligible reader nodes.

`readDeploymentDocument` loads additional `controlPlane.fragments` relative to the root document and rejects duplicate control-plane keys across those files. `resolveCollection` resolves input and delivery references, and `compileNamedControlCatalog` combines placement with adapter specifications supplied by the application. Nodes default to a scheduling capacity of 100 and can select a shared agent resource profile from `controlPlane.deployment.agentProfiles`.

## Package boundary

SCADA owns the shared collection and processing engines, storage and APIs. Plant applications supply the deployment DSL, device mappings, business rules, routes and HMI. See the [package boundary](docs/architecture/package-boundary.md).

[MIT license](LICENSE)
