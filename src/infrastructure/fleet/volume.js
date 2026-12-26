import { ensure, hash, keys, label, lookup, patchFor, scoped } from './guards.js';
import { inspectWorker } from './volumeWorker.js';
import { ready } from './patch.js';

const annotation = 'scada.io/migration';
const claims = 'persistentvolumeclaims';

export function validateVolume(plan) {
    keys(plan, ['id', 'namespace', 'kind', 'name', 'volume', 'workloadUid', 'sourceUid', 'source', 'target',
        'backup', 'storage', 'image', 'action']);
    scoped(plan);
    const names = [plan.source, plan.target, plan.backup];
    ensure(new Set(names).size === 3 && names.every(label) && label(plan.name) && label(plan.volume));
    ensure(['Deployment', 'StatefulSet'].includes(plan.kind) && !/^edge-(?:control|fleet|collector)/u.test(plan.name));
    ensure([plan.workloadUid, plan.sourceUid].every(value => { return typeof value === 'string' &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value); }));
    ensure(['migrate', 'rollback'].includes(plan.action) && /^[1-9]\d{0,5}Gi$/u.test(plan.storage));
    return plan;
}

export function volumeRules({ namespace, kind, name, source, target, backup }) {
    return [{ namespace, rules: [
        { apiGroups: ['apps'], resources: [`${kind.toLowerCase()}s`], verbs: ['get', 'patch'], resourceNames: [name] },
        { apiGroups: [''], resources: [claims], verbs: ['get'], resourceNames: [source, target, backup] },
        { apiGroups: [''], resources: [claims, 'pods'], verbs: ['create'] },
        { apiGroups: [''], resources: ['pods'], verbs: ['list'] }
    ] }];
}

function checkClaim(row, plan, source) {
    ensure(row?.metadata.uid && !row.metadata.deletionTimestamp && row.spec.storageClassName === 'local-path' &&
        row.spec.accessModes.join() === 'ReadWriteOnce' && (row.spec.volumeMode ?? 'Filesystem') === 'Filesystem', 'UnexpectedClaim');
    const size = row.spec.resources.requests.storage;
    ensure(/^[1-9]\d*Gi$/u.test(size) && parseInt(size, 10) <= parseInt(plan.storage, 10), 'UnsafeSize');
    if (source) {
        ensure(row.metadata.uid === plan.sourceUid && row.status.phase === 'Bound' && row.spec.volumeName &&
            row.status.capacity.storage === size, 'SourceDrift');
    } else {
        ensure(size === plan.storage && row.metadata.annotations?.[annotation] === hash({ ...plan, action: 'migrate' }) &&
            !row.spec.dataSource && !row.spec.dataSourceRef, 'ClaimConflict');
    }
}

function allocate(context, name) {
    const { plan, key, base } = context;
    const spec = { storageClassName: 'local-path', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: plan.storage } } };
    const metadata = { namespace: plan.namespace, name, annotations: { [annotation]: hash(plan) } };
    return { key, path: `${base}/${claims}`, method: 'POST', body: { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata, spec } };
}

function scale(context, stage, activate = false) {
    const { workload, key, path, index, ticket, plan } = context;
    const body = patchFor(workload);
    body.push({ op: 'add', path: '/metadata/annotations', value: { ...workload.metadata.annotations, [annotation]: `${stage}-${ticket}` } });
    if (activate) {
        body.push({ op: 'replace', path: `/spec/template/spec/volumes/${index}/persistentVolumeClaim/claimName`, value: plan.target });
    }
    body.push({ op: 'replace', path: '/spec/replicas', value: stage === 'offline' ? 0 : 1 });
    return { key, path, method: 'PATCH', body };
}

function busy(pod, plan) {
    return !['Succeeded', 'Failed'].includes(pod.status?.phase) && pod.spec.volumes?.some(row => {
        return [plan.source, plan.target, plan.backup].includes(row.persistentVolumeClaim?.claimName);
    });
}

async function transfer(context, request, rows) {
    const { workload, plan, ticket, base, key } = context;
    ensure(workload.spec.replicas === 0, 'ConcurrentScale');
    const { items } = await request(`${base}/pods`);
    if (!ready(workload, true) || items.some(pod => { return busy(pod, plan); })) { return { key, wait: true }; }
    if (plan.action === 'rollback') { return scale(context, 'rollback'); }
    const copy = inspectWorker(context, items, ticket, false);
    if (copy) { return copy; }
    ensure(new Set(rows.map(row => { return row.spec.volumeName; })).size === 3 &&
        rows.every(row => { return row.spec.volumeName && row.status.phase === 'Bound' &&
            row.status.capacity.storage === row.spec.resources.requests.storage; }), 'UnboundOrAliasedClaim');
    return inspectWorker(context, items, ticket, true) ?? scale(context, 'active', true);
}

function transition(context, request, rows) {
    const { plan, workload, key, index, ticket } = context;
    const mounted = workload.spec.template.spec.volumes[index]?.persistentVolumeClaim?.claimName;
    const state = workload.metadata.annotations?.[annotation];
    const rollback = plan.action === 'rollback';
    if (!state) {
        ensure(!rollback && mounted === plan.source && workload.spec.replicas === 1 && ready(workload), 'WorkloadNotReady');
        return scale(context, 'offline');
    }
    if (state === `offline-${ticket}` && mounted === plan.source) { return transfer(context, request, rows); }
    ensure(state === `${rollback ? 'rollback' : 'active'}-${ticket}` && mounted === (rollback ? plan.source : plan.target) &&
        workload.spec.replicas === 1, 'MigrationConflict');
    return ready(workload) ? null : { key, wait: true };
}

export async function inspectVolume(request, plan) {
    const { namespace, kind, name, source, backup, target } = validateVolume(plan);
    const key = `${namespace}/${kind}/${name}`;
    const base = `/api/v1/namespaces/${namespace}`;
    const path = `/apis/apps/v1/namespaces/${namespace}/${kind.toLowerCase()}s/${name}`;
    const workload = await request(path);
    ensure(workload.metadata.uid === plan.workloadUid && !workload.metadata.deletionTimestamp, 'WorkloadIdentity');
    const index = workload.spec.template.spec.volumes.findIndex(row => { return row.name === plan.volume; });
    ensure(index >= 0 && workload.spec.template.spec.volumes[index].persistentVolumeClaim, 'ExplicitClaimRequired');
    const rows = await Promise.all([source, backup, target].map(value => { return lookup(request, `${base}/${claims}/${value}`); }));
    rows.forEach((row, position) => { if (row || !position) { checkClaim(row, plan, !position); } });
    if (!rows[1] || !rows[2]) {
        ensure(!workload.metadata.annotations?.[annotation] && plan.action === 'migrate', 'LostClaim');
        return allocate({ plan, base, key }, rows[1] ? target : backup);
    }
    const ticket = hash([{ ...plan, action: 'migrate' }, ...rows.map(row => { return row.metadata.uid; })]);
    return transition({ plan, workload, path, key, base, index, ticket }, request, rows);
}
