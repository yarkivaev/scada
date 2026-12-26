import { isDeepStrictEqual } from 'node:util';
import { ensure, patchFor } from './guards.js';
import { ready } from './patch.js';
import { fleetBundle } from './bundle.js';

function program(resource, node) {
    ensure(ready(resource), 'ControllerNotReady');
    const pod = resource.spec.template.spec;
    const [container] = pod.containers;
    const index = pod.volumes.findIndex(row => { return row.name === 'fleet'; });
    ensure(resource.kind === 'Deployment' && resource.metadata.name === 'edge-controller' && resource.metadata.namespace === 'scada-edge'
        && resource.spec.strategy.type === 'Recreate' && resource.spec.replicas === 1 && pod.containers.length === 1
        && container.name === 'controller' && container.env.some(row => { return row.name === 'CONTROL_NODE_ID' && row.value === node; })
        && isDeepStrictEqual(container.command, ['node', 'app/fleet/start.js']) && pod.volumes[index]?.configMap?.name,
    'UnexpectedController');
    return { index, image: container.image, bundle: pod.volumes[index].configMap.name };
}

function replace(current, from, to) {
    const base = '/spec/template/spec';
    const patch = patchFor(current);
    for (const [key, path] of [['image', `${base}/containers/0/image`], ['bundle', `${base}/volumes/${from.index}/configMap/name`]]) {
        patch.push({ op: 'test', path, value: from[key] }, { op: 'replace', path, value: to[key] });
    }
    return patch;
}

function sameRollout(client, candidate) {
    const live = client.current();
    ensure(live.metadata.uid === candidate.metadata.uid && live.metadata.generation === candidate.metadata.generation &&
        isDeepStrictEqual(live.spec.template, candidate.spec.template), 'ConcurrentControllerChange');
    return live;
}

function verify(client, candidate) {
    client.wait();
    ensure(ready(sameRollout(client, candidate)), 'ControllerUnavailable');
}

function rollout(client, before, after, previous) {
    const candidate = client.patch(replace(previous, before, after), false);
    try {
        verify(client, candidate);
    } catch (error) {
        // Never roll back another publisher's change, even after a long timeout.
        const current = sameRollout(client, candidate);
        const restored = client.patch(replace(current, { ...after, index: before.index }, before), false);
        verify(client, restored);
        throw Object.assign(new Error('Controller rollout failed, previous version restored', { cause: error }), { code: 'RolledBack' });
    }
}

function preflight(client, previous, before, after, bundle) {
    ensure(client.bundle(before.bundle)?.immutable, 'MissingRollbackBundle');
    const target = client.bundle(after.bundle);
    if (target) { ensure(target.immutable && isDeepStrictEqual(target.data, bundle.data), 'BundleConflict'); }
    else { client.create(bundle, true); }
    client.patch(replace(previous, before, after), true);
    return !target;
}

export function releaseController(node, client, apply, image, policy) {
    ensure(image, 'UnpinnedController');
    const previous = client.current();
    const before = program(previous, node);

    const bundle = fleetBundle(policy);
    const after = { image, bundle: bundle.metadata.name };
    if (before.image === image && before.bundle === after.bundle) { return 'Unchanged'; }
    const create = preflight(client, previous, before, after, bundle);
    if (!apply) { return 'Checked'; }
    if (create) { client.create(bundle, false); }
    rollout(client, before, after, previous);
    return 'Updated';
}
