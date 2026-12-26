import { unifiedKey } from './names.js';
import { grants } from './lifecycle.js';

const name = 'edge-fleet-agent';
const namespace = 'scada-edge';
const metadata = { name, namespace };
const apiVersion = 'rbac.authorization.k8s.io/v1';

export function access(rows, extra, account = name) {
    const groups = new Map();
    for (const { key } of rows) {
        const [space, kind, target] = key.split('/');
        if (!groups.has(space)) { groups.set(space, []); }
        groups.get(space).push({ apiGroups: ['apps'], resources: [`${kind.toLowerCase()}s`],
            resourceNames: [target], verbs: ['get', 'patch'] });
    }
    groups.get(namespace).push({ apiGroups: [''], resources: ['secrets'], verbs: ['get', 'create'] });
    for (const group of extra) { groups.get(group.namespace).push(...group.rules); }
    return [...groups].flatMap(([space, rules]) => {
        const role = account === name ? name : 'edge-controller-fleet';
        return [{ apiVersion, kind: 'Role', metadata: { name: role, namespace: space }, rules },
            { apiVersion, kind: 'RoleBinding', metadata: { name: role, namespace: space },
                subjects: [{ kind: 'ServiceAccount', name: account, namespace }],
                roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: role } }];
    });
}

export function bootstrap(desired, node, image) {
    if (!desired.nodes[node] || !/^[\w./:-]+@sha256:[a-f0-9]{64}$/u.test(image)) { throw new Error('Expected node and pinned agent image'); }
    const { scopes, extra } = grants(desired.lifecycle?.[node]);
    if (desired.nodes[node].some(row => { return row.key === unifiedKey; })) {
        const account = 'edge-controller';
        return { apiVersion: 'v1', kind: 'List', items: [
            { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: account, namespace } },
            ...access(desired.nodes[node], extra, account)
        ] };
    }
    const labels = { app: name };
    const container = { name, image, command: ['node', 'bin/control-plane.js', 'agent', node],
        envFrom: [{ secretRef: { name: 'edge-fleet-auth' } }],
        env: ['ca.crt', 'tls.crt', 'tls.key'].map((file, i) => {
            return { name: ['CONTROL_CA', 'CONTROL_CERT', 'CONTROL_KEY'][i], value: `/tls/${file}` };
        }),
        volumeMounts: [{ name: 'tls', mountPath: '/tls', readOnly: true }],
        securityContext: { runAsUser: 1000, runAsNonRoot: true, allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } } };
    if (scopes.length) { container.env.push({ name: 'FLEET_SCOPES', value: JSON.stringify(scopes) }); }
    const spec = { serviceAccountName: name, imagePullSecrets: [{ name: 'gitlab-registry' }], containers: [container],
        volumes: [{ name: 'tls', secret: { secretName: `${node}-control-client-v2` } }] };
    return { apiVersion: 'v1', kind: 'List', items: [
        { apiVersion: 'v1', kind: 'ServiceAccount', metadata }, ...access(desired.nodes[node], extra),
        { apiVersion: 'apps/v1', kind: 'Deployment', metadata,
            spec: { replicas: 1, strategy: { type: 'Recreate' }, selector: { matchLabels: labels }, template: { metadata: { labels }, spec } } }
    ] };
}
