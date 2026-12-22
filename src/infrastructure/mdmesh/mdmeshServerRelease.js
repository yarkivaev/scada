import deploymentTemplate from '../deploy/deploymentTemplate.js';

function label(value, context) {
    if (typeof value !== 'string' || value.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(value)) {
        throw new Error(`Invalid HMI ${context}`);
    }
}

function databaseSettings({ postgresNamespace, postgresHost }, namespace) {
    label(postgresNamespace, 'database namespace');
    const database = postgresHost?.split('.');
    if (postgresNamespace === namespace || database?.length !== 5 || database[1] !== postgresNamespace || database.slice(2).join('.') !== 'svc.cluster.local') {
        throw new Error('HMI database must use a cluster Service outside its namespace');
    }
    label(database[0], 'database service');
}

function authenticationSettings({ authentication }, { namespace, authenticationProvider }) {
    if (authentication?.provider !== authenticationProvider || authentication.namespace === namespace) {
        throw new Error('HMI authentication must remain outside the application namespace');
    }
    label(authentication.namespace, 'authentication namespace');
    if (new URL(authentication.portalUrl).protocol !== 'https:') { throw new Error('HMI authentication requires HTTPS'); }
}

function imageSettings(values) {
    for (const key of ['serverImage', 'webImage', 'supervisorImage']) {
        if (typeof values[key] !== 'string' || !/@sha256:[a-f0-9]{64}$/u.test(values[key])) {
            throw new Error(`HMI ${key} requires an immutable digest`);
        }
    }
    if (values.publicConsole?.enabled && !/@sha256:[a-f0-9]{64}$/u.test(values.publicConsole.image || '')) {
        throw new Error('HMI public console requires an immutable digest');
    }
}

function settings(values, policy) {
    const url = new URL(values.baseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
        throw new Error('HMI orchestrator requires a public HTTPS origin');
    }
    imageSettings(values);
    for (const key of ['secret', 'pullSecret']) { label(values[key], key); }
    if (values.admin && (values.admin.login !== 'admin' || typeof values.admin.password !== 'string' || !values.admin.password.length)) {
        throw new Error('Managed MDMesh administrator requires login admin and a nonempty password');
    }
    authenticationSettings(values, policy);
    databaseSettings(values, policy.namespace);
}

/** Compile an isolated MDMesh release from the supplied catalog and service policy. */
export default function mdmeshServerRelease(target, catalog, values, policy) {
    if (catalog.namespace !== policy.namespace) { throw new Error(`HMI workloads require their dedicated ${policy.namespace} namespace`); }
    settings(values, policy);
    return { context: target, namespace: catalog.namespace, release: deploymentTemplate(policy.release, { target }),
        chart: policy.chart, fieldManager: policy.fieldManager,
        values: { ...values, platformResources: false, catalog, planJSON: JSON.stringify(catalog) } };
}
