import { ensure, hash, keys, label, lookup, scoped, subset } from './guards.js';

function step(row) {
    const create = row.op === 'createTable';
    keys(row, create ? ['op', 'table', 'primaryKey'] : ['op', 'table', 'column', 'type']);
    ensure([row.table, create ? row.primaryKey : row.column].every(value => {
        return typeof value === 'string' && /^[a-z][a-z0-9_]{0,62}$/u.test(value);
    }) && row.table !== 'fleet_schema_migrations');
    ensure(create || (row.op === 'addColumn' && ['text', 'bigint', 'integer', 'boolean'].includes(row.type)));
}

export function validateDatabase(plan) {
    keys(plan, ['namespace', 'id', 'image', 'secret', 'systemIdentifier', 'backup', 'steps']);
    scoped(plan);
    const { backup, steps } = plan;
    keys(backup, ['id', 'attempt', 'claim', 'sha256']);
    ensure(label(plan.secret) && typeof plan.systemIdentifier === 'string' && /^[1-9]\d{0,19}$/u.test(plan.systemIdentifier));
    ensure(label(backup.claim) && label(backup.id) && /^\d{8}-[a-z0-9][a-z0-9-]{0,29}$/u.test(backup.id) &&
        Number.isInteger(backup.attempt) && backup.attempt >= 1 && backup.attempt <= 999 &&
        typeof backup.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(backup.sha256));
    ensure(Array.isArray(steps) && steps.length && steps.length <= 32);
    steps.forEach(step);
    return plan;
}

function restoreName({ id, attempt }) { return `edge-dsl-restore-${id}${attempt === 1 ? '' : `-r${attempt}`}`; }

export function databaseRules({ namespace, id, backup }) {
    const group = { apiGroups: ['batch'], resources: ['jobs'] };
    return [{ namespace, rules: [{ ...group, resourceNames: [restoreName(backup), `fleet-db-${id}`], verbs: ['get'] },
        { ...group, verbs: ['create'] }] }];
}

function finished(job) {
    const conditions = job.status?.conditions ?? [];
    ensure(!job.metadata.deletionTimestamp && !conditions.some(row => { return row.type === 'Failed' && row.status === 'True'; }), 'JobFailed');
    return conditions.some(row => { return row.type === 'Complete' && row.status === 'True'; });
}

function volume(backup) {
    return { name: 'backup', persistentVolumeClaim: { claimName: backup.claim, readOnly: true } };
}

function mount(backup) {
    return { name: 'backup', mountPath: '/backup', readOnly: true, subPath: `dsl-managed-backups/${backup.id}` };
}

function verified(job, backup, prefix) {
    const pod = job.spec.template.spec;
    const { labels } = job.metadata;
    ensure(labels?.[`${prefix}/backup`] === backup.id && labels[`${prefix}/purpose`] === 'dsl-restore-verification' &&
        pod.volumes.some(row => { return subset(row, volume(backup)); }) && pod.containers.some(row => {
            return row.name === 'restore' && row.volumeMounts.some(item => { return subset(item, mount(backup)); });
        }), 'RestoreMismatch');
    if (!finished(job)) { return false; }
    const age = Date.now() - Date.parse(job.status.completionTime);
    ensure(age >= -5000 && age <= 3600000, 'ExpiredRestore');
    return true;
}

function migration(plan, name) {
    const env = [{ name: 'POSTGRES_ADMIN_URL', valueFrom: { secretKeyRef: { name: plan.secret, key: 'POSTGRES_ADMIN_URL' } } }];
    const securityContext = { runAsUser: 70, runAsGroup: 70, runAsNonRoot: true, readOnlyRootFilesystem: true,
        allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } };
    const worker = { name: 'migration', image: plan.image, command: ['node', 'bin/fleet-database.js', JSON.stringify(plan)],
        env, volumeMounts: [mount(plan.backup)], securityContext };
    const spec = { containers: [worker], volumes: [volume(plan.backup)], restartPolicy: 'Never',
        automountServiceAccountToken: false, imagePullSecrets: [{ name: 'gitlab-registry' }] };
    return { apiVersion: 'batch/v1', kind: 'Job', metadata: { name, namespace: plan.namespace, annotations: { 'scada.io/plan': hash(plan) } },
        spec: { backoffLimit: 2, activeDeadlineSeconds: 1800, template: { spec } } };
}

export async function inspectDatabase(request, plan, prefix = 'scada.io') {
    const { namespace, id, backup } = validateDatabase(plan);
    const path = `/apis/batch/v1/namespaces/${namespace}/jobs`;
    const name = `fleet-db-${id}`;
    const key = `${namespace}/Job/${name}`;
    const body = migration(plan, name);
    const existing = await lookup(request, `${path}/${name}`);
    if (existing) {
        ensure(subset(existing, body) && !existing.spec.template.spec.containers[0].args?.length, 'JobConflict');
        return finished(existing) ? null : { key, wait: true };
    }
    const proof = await request(`${path}/${restoreName(backup)}`);
    return verified(proof, backup, prefix) ? { key, path, method: 'POST', body } : { key, wait: true };
}
