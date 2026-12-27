# Shadow DSL release channels

Use one channel per deployment group with one trusted profile. Edge and central
can subscribe independently. The host supplies a Map of binding IDs to
{machine, ports, operation} contracts. Ports are the expected {name, inputs,
kind, output} from a reviewed model. Never derive the contract from uploaded
code. Bump the profile ID when the compiler ABI, validator or input semantics
change. Each process must supply the same profile for this channel.

```js
import * as sdk from '@aws-sdk/client-s3';
import { publication, activation, s3ReleaseStore } from '@yarkivaev/scada/dsl';

const profile = {
  id: 'line-v1',
  contracts: new Map([['probe-a', {
    machine: 'oven-a',
    ports: { name: 'heat', inputs: { probe: 'series<°C>' }, kind: 'temp', output: 'temp' },
  }]]),
};
const catalog = publication(s3ReleaseStore(client, bucket, sdk), 'cell', profile);
const draft = { format: 1, profile: 'line-v1', bindings: [
  { id: 'probe-a', machine: 'oven-a', source, params: { quiet: 30000 } },
] };
const version = catalog.validate(draft);
await catalog.publish(draft, null);
```

Supply a configured SDK v3 client with deadlines, TLS and conditional PutObject
support. Use a dedicated bucket with versioning, reader-only node credentials,
and a separate trusted publication service. Confirm stale If-Match and duplicate
If-None-Match requests fail on the target MinIO installation before enabling it.
Limit upload bodies to 1 MiB before parsing. Accept trusted authors only.
Keep credentials and operation validators outside the document.

## Editor integration

Expose these application methods behind the host's authorization and audit
layer. Bind channel and profile on the server. Record operator, old and new
revision, version and outcome. Do not forward raw storage errors to clients.

1. Read `await catalog.desired()` and retain its opaque ETag with the draft.
   A missing head returns null. `await catalog.edit(head.version)` returns
   an independent JSON document with the sources and numeric overrides.
2. `catalog.validate(draft)` checks every binding and returns its package
   digest. Use integer milliseconds for durations. Preserve JSON key order
   for stable digests. Compilation errors include line numbers where available.
3. `await catalog.publish(draft, head.etag)` writes an immutable candidate,
   reads it back, then conditionally replaces the head. Use null for initial
   creation only. On conflict reload and reconcile. Never retry unconditionally.
4. Roll back with `await catalog.select(head.previous, head.etag)` when previous
   is present. Any retained version can be selected. Each selection writes a
   fresh revision. Keep releases under `dsl/v1/<channel>/releases/<digest>.json`
   for rollback. The only mutable key is `dsl/v1/<channel>/desired.json`.

## Node integration

Create `const node = activation(catalog, history)` with a read-only client.
Call `await node.refresh()` on startup and on a bounded polling interval.
Continue the old worker on error and retry with backoff. The host must supply
a complete ordered journal slice via `history(bindingId, modelVersion)` returning
`{complete: true, through, events, seed}`. The optional seed is a trusted
checkpoint of this exact model and machine. Include ticks. The host guarantees
continuity within the slice and fences delivery at the replay boundary. A
missing journal, unknown gaps or absent first input must remain unverified.
Run replay in the shadow process, with bounded history and no external effects.

Forward live events through `node.step(id, event)`. Forward idle ticks according
to `node.deadline(id)`. Persist `node.checkpoint(id)` with the journal position.
A failed or stale refresh leaves the current process on its last active group.
On restart the host must bootstrap again. No distributed atomicity is assumed.
Report `node.status()` (last requested digest, active digest, pending and failure)
per node. Reconcile it against the latest head independently. A matching digest
does not establish that outputs agree with production.
