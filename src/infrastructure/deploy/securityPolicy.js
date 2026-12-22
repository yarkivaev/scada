import {databaseSecurity} from './databaseSecurity.js';

/** Extract broker policy without treating metadata-only DB protection as a broker migration. */
export function brokerPolicy(security) {
    if (security === undefined || security === null) { return undefined; }
    if (typeof security !== 'object' || Array.isArray(security)) { throw new TypeError('Security policy must be an object'); }
    databaseSecurity(security);
    if (security.phase === undefined) {
        if (!security.database || Object.keys(security).some((key) => { return key !== 'database'; })) {
            throw new TypeError('Database-only security policy accepts only database metadata');
        }
        return undefined;
    }
    if (!['prepare','switch','retire'].includes(security.phase)) { throw new TypeError('Explicit broker migration phase required'); }
    return security;
}
