import { z } from 'zod';

const id = z.string().regex(/^[0-9a-f]{64}$/u);
const mode = z.enum(['observe', 'approval', 'autonomous']);
const command = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('status'), id: id.optional() }),
    z.strictObject({ action: z.literal('audit'), cursor: z.string().max(512).optional() }),
    z.strictObject({ action: z.literal('health') }),
    z.strictObject({ action: z.literal('approve'), id }),
    z.strictObject({ action: z.literal('cancel'), id }),
    z.strictObject({ action: z.literal('resolve'), id, fenced: z.literal(true) }),
    z.strictObject({ action: z.literal('rollback'), id }),
    z.strictObject({ action: z.literal('mode'), mode })
]);

function authorized(input, identity) {
    const parsed = command.safeParse(input);
    if (!parsed.success) { throw new Error('Invalid queue command'); }
    if (!identity?.actor || !['read', 'approve', 'admin'].includes(identity.role)) { throw new Error('Queue command forbidden'); }
    return parsed.data;
}

function administer(service, data, identity, allowWrites) {
    if (identity.role === 'read') { throw new Error('Queue command forbidden'); }
    if (data.action === 'mode') {
        if (data.mode !== 'observe' && (identity.role !== 'admin' || !allowWrites)) { throw new Error('Queue command forbidden'); }
        return service.mode(data.mode, identity.actor);
    }
    if (data.action === 'resolve') {
        if (identity.role !== 'admin') { throw new Error('Queue command forbidden'); }
        return service.resolve(data.id, identity.actor, data.fenced);
    }
    if (!allowWrites) { throw new Error('Queue command forbidden'); }
    return service[data.action](data.id, identity.actor);
}

export default function queueCommands(service, { allowWrites = true } = {}) {
    return function execute(input, identity) {
        return Promise.resolve().then(() => {
            const data = authorized(input, identity);
            switch (data.action) {
            case 'status': return service.status(data.id);
            case 'audit': return service.audit(data.cursor);
            case 'health': return service.health();
            default: return administer(service, data, identity, allowWrites);
            }
        });
    };
}
