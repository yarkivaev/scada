import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import watchCurrentReading from '../../../src/infrastructure/streams/watchCurrentReading.js';

describe('current reading watch', function() {
    it('refreshes on invalidation, retries a failed read, and drops an in-flight reading on cancel', async function() {
        const pending = Promise.withResolvers();
        let notify;
        let cancelled = 0;
        let attempt = 0;
        const reading = { timestamp: new Date('2026-02-01T12:00:00Z'), value: 12, unit: 'kPa' };
        const seen = [];
        const handle = watchCurrentReading({
            intervalMs: 60000,
            subscribe(invalidate) {
                notify = invalidate;
                return { cancel() { cancelled += 1; } };
            },
            async read() {
                attempt += 1;
                if (attempt === 1) { throw new Error('read unavailable'); }
                return attempt === 2 ? reading : pending.promise;
            },
            onReading(row) { seen.push(row); }
        });
        try {
            notify();
            await turn();
            notify();
            await turn();
            notify();
            handle.cancel();
            pending.resolve({ ...reading, value: 20 });
            await turn();
            assert.deepEqual(seen, [reading]);
            assert.equal(cancelled, 1);
        } finally { handle.cancel(); }
    });
});
