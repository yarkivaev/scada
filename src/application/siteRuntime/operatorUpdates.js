import operator from '../../domain/operator/operator.js';
import centralOperators from '../../infrastructure/operators/centralOperators.js';
import edgeOperators from '../../infrastructure/operators/edgeOperators.js';
import operatorExtras, { operatorIdentityKeys } from '../../infrastructure/operators/operatorExtras.js';

/** Add PATCH support for catalog-owned operator fields. */
export function centralOperatorsUpdate(client, basePath) {
    return Object.freeze({
        ...centralOperators(client, basePath),
        async update(id, fields) {
            const row = await client.patchJson(`${basePath}/operators/${id}`, fields);
            if (row.id === undefined || row.id === null) { throw new Error('central operators item missing id'); }
            return {
                ...operator(row.id, row.cardUid, row.firstName, row.lastName, row.displayName),
                ...operatorExtras(row, operatorIdentityKeys())
            };
        }
    });
}

/** Forward operator changes to central and refresh the local materialized catalog. */
export function edgeOperatorsUpdate(cache, source) {
    return Object.freeze({
        ...edgeOperators(cache, source),
        async update(id, fields) {
            if (typeof source?.update !== 'function') {
                const error = new Error('CENTRAL_PLANT_URL is required for edge operator update');
                error.routeCode = 'SERVICE_UNAVAILABLE';
                error.routeStatus = 503;
                throw error;
            }
            const updated = await source.update(id, fields);
            cache.replace(await source.pull());
            return updated;
        }
    });
}
