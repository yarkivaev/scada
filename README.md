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

The optional `artifacts` section selects the bundle deployment targets and a JVM profile when needed. Kubernetes chart templates can declare the runtime in a resource annotation. The following binding runs `collector` through the application manifest and keeps the installed bundle read-only in the container.

```yaml
metadata:
  annotations:
    scada.io/runtime: '{"reader":{"service":"collector"}}'
```

The map keys identify containers. Use `service` or `job` for a named declaration, or `jvm: true` for a JVM profile. An optional `args` array supplies application arguments. Unannotated manifests can still use conventional `node bin/<name>.js` commands or explicit compatibility aliases.

## Collection deployment DSL

A deployment document can declare equipment endpoints in `sources`, logical inputs in `streams`, and assignment policy in `controlPlane.readers`. Each reader refers to one stream through its key or to a list under `streams`. Its ordered `eligible` nodes and requested `copies` guide the controller. A source address can be a `$secret` reference that the executing adapter resolves. Push sources declare their API and event type through a stream.

`delivery` can group streams and processing outputs with the same destination under a `streams` list and a `to` target. It derives senders from reader or workload placement. A `$ref: localState` target uses the machine's home from `controlPlane.localState.placements`. Archive destinations may receive data without participating in reads.

`readDeploymentDocument` loads `controlPlane.fragments` and machine type processing profiles relative to the root document. It rejects duplicate control-plane keys across fragments. `resolveCollection` resolves inputs and delivery references. `compileNamedControlCatalog` combines placement with application adapter specifications. `bindControlInstallation` joins topology with installation settings and agent options from server profiles. The default node scheduling capacity is 100.

## Package boundary

SCADA owns the shared collection and processing engines, storage and APIs. Plant applications supply the deployment DSL, device mappings, business rules, routes and HMI. See the [package boundary](docs/architecture/package-boundary.md).

[MIT license](LICENSE)

### Experimental event DSL

Import `compile`, `create`, `replay`, `revision`, `diff`, `digest` and
`shadowStep` from `@yarkivaev/scada/dsl`. The host owns the input log,
checkpoint storage, operation policy and publication. See
[test programs](test/application/dsl/testDsl.js) for the supported subset.

Use `compile(text, overrides, operation)` with a trusted operation descriptor
`{name, actions, validate}` for mass events. The validator is a pure predicate.
Create one worker per machine with `create(model, machine, checkpoint)`.
Pass ordered events with increasing offsets and UTC milliseconds to `step`.
Send a `$tick` at the worker deadline when the input stream is idle.
Persist the returned changes and the new checkpoint atomically. Rebuild from
an earlier checkpoint on corrections or changes to the host policy.
Checkpoints identify the program text and parameters, not the host predicate.
Use trusted programs and snapshots only. The interpreter is not a sandbox.

See [shadow DSL release channels](docs/dsl-publication.md) for the MinIO adapter, publication API and node activation contract.
