import assert from 'node:assert/strict';

let edgeHistoricalWorker;
let centralHistoricalWorker;

function request(targetId, commandId) {
    return {
        targetId,
        commandId,
        range: { start: 10, end: 20 },
        requiredContext: { start: 0, end: 30 },
        requiredPosition: 4,
        rulesVersion: '3',
        input: { reference: `telemetry/${commandId}` }
    };
}

function queue() {
    const rows = [];
    return {
        async register(value, route) {
            const job = { request: value, route, status: 'pending', order: rows.length + 1 };
            rows.push(job);
            return job;
        },
        async read(targetId, commandId) {
            return rows.find(job => { return job.request.targetId === targetId && job.request.commandId === commandId; });
        },
        async update(job, changes) {
            Object.assign(job, changes);
            return job;
        },
        async pending(route, { after, limit }) {
            const items = rows.filter(job => { return job.order > (after ?? 0) && job.route === route && job.status === 'pending'; });
            return { items: items.slice(0, limit), after: items.length > limit ? items[limit - 1].order : null };
        }
    };
}

describe('historical segment worker', () => {
    before(async () => {
        ({ edgeHistoricalWorker, centralHistoricalWorker } = await import('../../../src/application/segmentState/historicalWorker.js'));
    });

    it('keeps edge work pending until central durably admits it', async () => {
        const jobs = queue();
        const sent = Promise.withResolvers();
        const admitted = Promise.withResolvers();
        const edge = edgeHistoricalWorker({ jobs, async send(value) {
            sent.resolve(value);
            await admitted.promise;
        } });
        const late = request('kiln-a/phase', 'late-1');
        const staged = await edge.route(late, []);
        const draining = edge.drain();
        assert.deepEqual(await sent.promise, late);
        assert.equal(staged.status, 'pending');
        admitted.resolve();
        await draining;
        assert.equal(staged.status, 'delivered');
    });

    it('processes another target beyond a failed page without overtaking the failed target', async () => {
        const jobs = queue();
        const sent = [];
        const errors = [];
        let offline = true;
        const ports = { jobs, pageSize: 1, onError(error) { errors.push(error.message); },
            async send({ commandId }) {
                sent.push(commandId);
                if (commandId === 'late-a1' && offline) { throw new Error('offline'); }
            }
        };
        const edge = edgeHistoricalWorker(ports);
        await edge.route(request('kiln-a/phase', 'late-a1'), []);
        await edge.route(request('kiln-a/phase', 'late-a2'), []);
        await edge.route(request('kiln-b/phase', 'late-b1'), []);
        await edge.drain();
        await edge.drain();
        await edge.drain();
        assert.deepEqual(sent, ['late-a1', 'late-b1']);
        assert.deepEqual(errors, ['offline']);
        offline = false;
        const restarted = edgeHistoricalWorker(ports);
        await restarted.drain();
        await restarted.drain();
        assert.deepEqual(sent, ['late-a1', 'late-b1', 'late-a1', 'late-a2']);
    });

    it('aborts a stalled delivery and lets another target finish its page', async () => {
        const jobs = queue();
        const errors = [];
        let cancelled = false;
        const edge = edgeHistoricalWorker({
            jobs,
            timeoutMs: 15,
            onError(error) { errors.push(error.code); },
            async send({ targetId }, { signal }) {
                if (targetId !== 'kiln-a/phase') { return; }
                await new Promise((resolve) => {
                    signal.addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true });
                });
            }
        });
        const waiting = await edge.route(request('kiln-a/phase', 'late-a1'), []);
        const ready = await edge.route(request('kiln-b/phase', 'late-b1'), []);
        await edge.drain();
        assert.equal(cancelled, true);
        assert.equal(waiting.status, 'pending');
        assert.equal(ready.status, 'delivered');
        assert.deepEqual(errors, ['OPERATION_TIMEOUT']);
    });

    it('runs central jobs from an opt-in polling loop and leaves lagging targets pending', async () => {
        const jobs = queue();
        const submitted = Promise.withResolvers();
        const central = centralHistoricalWorker({
            jobs,
            intervalMs: 100,
            async readContext({ targetId }) {
                return { position: targetId === 'kiln-a/phase' ? 3 : 4, coverage: [{ start: 0, end: 30 }] };
            },
            async calculate() { return { segments: [{ start: 10, end: 20, state: 'off' }] }; },
            async submitProposal(command) {
                submitted.resolve(command);
                return { position: 5 };
            }
        });
        const lagging = await central.admit(request('kiln-a/phase', 'late-a1'));
        const ready = await central.admit(request('kiln-b/phase', 'late-b1'));
        assert.equal(ready.status, 'pending');
        central.start();
        try {
            const command = await submitted.promise;
            assert.equal(command.targetId, 'kiln-b/phase');
            assert.equal(command.expectedRevision, 4);
        } finally { await central.stop(); }
        assert.equal(lagging.status, 'pending');
        assert.equal(ready.status, 'committed');
    });

    it('continues with the next request for a target after an unchanged calculation', async () => {
        const jobs = queue();
        const proposed = [];
        const central = centralHistoricalWorker({
            jobs,
            async readContext() { return { position: 4, coverage: [{ start: 0, end: 30 }] }; },
            async calculate({ commandId }) {
                return commandId === 'late-a1' ? null : { segments: [{ start: 10, end: 20, state: 'off' }] };
            },
            async submitProposal(command) {
                proposed.push(command);
                return { position: 5 };
            }
        });
        const unchanged = await central.admit(request('kiln-a/phase', 'late-a1'));
        const changed = await central.admit(request('kiln-a/phase', 'late-a2'));
        await central.drain();
        assert.equal(unchanged.status, 'unchanged');
        assert.equal(changed.status, 'committed');
        assert.equal(proposed.length, 1);
    });
});
