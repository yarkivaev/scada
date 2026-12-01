/** Read desired placement and observe the configured quorum endpoints. */
import { clientFromEnv } from '../../application/control/controlClient.js';
import controlStore from '../../application/control/controlStore.js';
import { z } from 'zod';
import { managementMetric, urlOf } from './protocol.js';
import kubeObservation from './kubeObservation.js';

function placement({ catalog, assignments }) {
    if (!Array.isArray(catalog?.nodes) || !Array.isArray(catalog.tasks)) {
        throw new Error('quorum controller has no catalog');
    }
    const costs = new Map(catalog.tasks.map(({ taskId, cost }) => { return [taskId, cost ?? 1]; }));
    return catalog.nodes.flatMap(({ id: resource, capacity }) => {
        const desired = Object.hasOwn(assignments, resource) ? assignments[resource].assignments : undefined;
        const limit = { name: 'capacity', resource, unit: 'cost', value: capacity };
        if (!Array.isArray(desired)) {
            return [{ name: 'assigned-tasks', resource, unit: 'tasks', error: 'no assignment snapshot' }, limit];
        }
        const cost = desired.reduce((total, { taskId }) => { return total + (costs.get(taskId) ?? 1); }, 0);
        return [
            { name: 'assigned-tasks', resource, unit: 'tasks', value: desired.length },
            { name: 'assigned-cost', resource, unit: 'cost', value: cost }, limit
        ];
    });
}

const memberId = /^[1-9][0-9]{0,19}$/u;

function withoutStoreCredentials(env, prefix) {
    return { ...env, [`${prefix}_USERNAME`]: undefined, [`${prefix}_PASSWORD`]: undefined };
}

async function readMember(call, resource) {
    try {
        const status = await call('/v3/maintenance/status', {});
        const id = status.header?.member_id;
        if (typeof id === 'string' && memberId.test(id)) {
            return { resource, id, isLeader: status.leader === id };
        }
    } catch {
        // Return an unavailable member without suppressing other endpoints.
    }
    return { resource };
}

function memberMetrics({ resource, id, isLeader }) {
    return [
        { name: 'etcd-endpoint-up', unit: '', resource, value: Number(Boolean(id)) },
        { name: 'etcd-member-leader', unit: '', resource,
            ...(id ? { value: Number(isLeader) } : { error: 'member status unavailable' }) }
    ];
}

function voterMetrics(members, observations) {
    if (!Array.isArray(members) || !members.length || members.some((member) => {
        return typeof member?.ID !== 'string' || !memberId.test(member.ID);
    })) {
        return [{ name: 'etcd-voters', unit: 'members', error: 'membership unavailable' }];
    }
    const voters = new Set(members.filter(({ isLearner }) => { return !isLearner; }).map(({ ID }) => { return ID; }));
    const reachable = new Set(observations.map(({ id }) => { return id; }).filter((id) => { return voters.has(id); }));
    if (!voters.size) {
        return [{ name: 'etcd-voters', unit: 'members', error: 'membership has no voters' }];
    }
    return [
        { name: 'etcd-voters', unit: 'members', value: voters.size },
        { name: 'etcd-voters-reachable', unit: 'members', value: reachable.size },
        { name: 'etcd-voters-required', unit: 'members', value: Math.floor(voters.size / 2) + 1 }
    ];
}

function quorumReader(endpoints, env, prefix) {
    const transport = withoutStoreCredentials(env, prefix);
    const list = clientFromEnv(transport, prefix);
    const clients = endpoints.map((endpoint) => {
        const call = clientFromEnv({ ...transport, [`${prefix}_ENDPOINTS`]: endpoint }, prefix);
        return { call, resource: new URL(endpoint).host };
    });
    return async () => {
        const [membership, current] = await Promise.all([
            list('/v3/cluster/member/list', {}).catch(() => { return {}; }),
            Promise.all(clients.map(({ call, resource }) => { return readMember(call, resource); }))
        ]);
        return [...current.flatMap(memberMetrics), ...voterMetrics(membership?.members, current)];
    };
}

const serviceResponse = z.object({ metrics: z.array(managementMetric).max(500) });

export default function controlLoad({ site, envPrefix, keyPrefix, quorum, kubernetes }, env, { run } = {}) {
    if (kubernetes) {
        return { site, async sample() {
            try {
                const data = await kubeObservation(kubernetes, '/v1/observations/control', run);
                return serviceResponse.parse(data).metrics;
            } catch {
                throw new Error('control observation unavailable');
            }
        } };
    }
    const endpoints = (env[`${envPrefix}_ENDPOINTS`] ?? '').split(',').map((endpoint) => { return endpoint.trim(); }).filter(Boolean);
    endpoints.forEach((endpoint) => { urlOf(endpoint); });
    const store = controlStore(clientFromEnv(env, envPrefix), keyPrefix);
    const quorumMetrics = quorum && quorumReader(endpoints, env, envPrefix);
    async function desired() {
        const view = await store.read().catch(() => { throw new Error('quorum controller read failed'); });
        return placement(view);
    }
    return { site, async sample() {
        if (!quorumMetrics) { return desired(); }
        const [assigned, health] = await Promise.all([
            desired().catch((error) => { return [{ name: 'control-placement', unit: '', error: error.message }]; }),
            quorumMetrics()
        ]);
        return [...assigned, ...health];
    } };
}
