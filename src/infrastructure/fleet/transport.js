import { inCluster } from '@yarkivaev/fleet/kubernetes';
import { clientFromEnv } from '@yarkivaev/scada/control';
import { healthy } from './state.js';

const request = inCluster();
export async function kube(path, method = 'GET', body = undefined) {
    try { return await request(path, method, body, method === 'PATCH' ? 'application/json-patch+json' : 'application/json'); }
    catch (error) {
        if (error.status) { error.code = `HTTP${error.status}`; }
        throw error;
    }
}

export function gateway(env) {
    if (!env.CONTROL_USERNAME || !env.CONTROL_PASSWORD || !env.CONTROL_CA || !env.CONTROL_CERT || !env.CONTROL_KEY ||
        !env.CONTROL_ENDPOINTS?.split(',').every(url => { return url.startsWith('https://'); })) {
        throw new Error('Expected authenticated Control endpoints and mTLS');
    }
    return clientFromEnv(env);
}

export function quorum(env, call, { cluster, voters }) {
    if (!cluster || !Number.isSafeInteger(voters) || voters < 3) { throw new Error('Invalid fleet quorum policy'); }
    const probes = env.CONTROL_ENDPOINTS.split(',').map(url => {
        return gateway({ ...env, CONTROL_ENDPOINTS: url });
    });
    return async node => {
        const { members } = await call('/v3/cluster/member/list', {});
        const others = members.filter(row => { return row.name !== node; });
        if (members.length !== voters || members.some(row => { return row.isLearner; }) || others.length !== voters - 1) { return false; }
        const rows = await Promise.all(probes.map(probe => {
            return probe('/v3/maintenance/status', {}).catch(() => { return null; });
        }));
        const ids = new Set(others.map(row => { return row.ID; }));
        return healthy(rows.filter(row => { return ids.has(row?.header?.member_id); }), cluster, Math.floor(voters / 2) + 1);
    };
}
