import { timingSafeEqual } from 'node:crypto';
import { errorResponse } from '@yarkivaev/simple-server';

function strongProxyToken(value) {
    return typeof value === 'string' && value.length === 64 && /^[a-fA-F0-9]{64}$/u.test(value);
}

/** Explicit rollout gate: legacy callers retain current behavior until enabled. */
export function proxyPolicy(environment = process.env) {
    const required = environment.SCADA_TRUSTED_PROXY_REQUIRED ?? 'false';
    if (!['true','false'].includes(required)) { throw new Error('SCADA_TRUSTED_PROXY_REQUIRED must be true or false'); }
    const token = environment.SCADA_TRUSTED_PROXY_TOKEN || '';
    if (required === 'true' && !strongProxyToken(token)) {
        throw new Error('SCADA_TRUSTED_PROXY_TOKEN must contain 64 hexadecimal characters');
    }
    return {required:required === 'true',token};
}

function identityTrusted(headers, policy) {
    if (!policy.required) { return true; }
    const presented = headers['x-scada-proxy-token'];
    return strongProxyToken(presented)
        && timingSafeEqual(Buffer.from(presented),Buffer.from(policy.token));
}

export function trustedGroups(headers, policy) {
    return identityTrusted(headers,policy) ? headers['remote-groups'] || '' : '';
}

function sanitizeIdentity(headers, policy) {
    if (!identityTrusted(headers,policy)) {
        for (const header of ['remote-groups','remote-user','remote-email','remote-name']) { delete headers[header]; }
    }
}

/** Build authorization for configured groups and an optional service bearer. */
export default function writeGuard(roles) {
    const roleSet = new Set(roles);
    function granted(groups) {
        return String(groups || '').split(',').some((group) => { return roleSet.has(group.trim()); });
    }

    /**
     * Returns whether this method and caller may change plant state.
     *
     * @param {string} method - HTTP method
     * @param {string} groups - Remote-Groups header
     * @param {string} authorization - Authorization header
     * @param {string} serviceToken - expected bearer for owner-routed writes
     * @returns {boolean} true when the call may proceed
     */
    function allowsMutation(method, groups, authorization, serviceToken) {
        if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
            return true;
        }
        if (granted(groups)) {
            return true;
        }
        return Boolean(serviceToken) && authorization === `Bearer ${serviceToken}`;
    }

    /**
     * Replaces the plant server request listener with the write role check.
     *
     * @param {object} httpServer - Node HTTP server from plantServer
     * @param {object} api - plant API with handle()
     * @param {string} serviceToken - bearer accepted for service writes
     */
    function installWriteGuard(httpServer, api, serviceToken, environment = process.env) {
        const policy = proxyPolicy(environment);
        httpServer.removeAllListeners('request');
        httpServer.on('request', (req, res) => {
            sanitizeIdentity(req.headers,policy);
            const groups = trustedGroups(req.headers,policy);
            const authorization = req.headers.authorization || '';
            if (allowsMutation(req.method, groups, authorization, serviceToken)) {
                api.handle(req, res);
                return;
            }
            errorResponse('FORBIDDEN', `write role required for ${req.method}`, 403).send(res);
        });
    }
    return { granted, allowsMutation, installWriteGuard };
}
