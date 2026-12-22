import { createHash } from 'node:crypto';

export default function brokerEvent(id, payload) {
    if (id === undefined) { return {}; }
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)) {
        throw new TypeError('Invalid broker event ID');
    }
    return { event: { id, fingerprint: createHash('sha256').update(payload).digest('hex') } };
}
