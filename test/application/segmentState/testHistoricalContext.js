import assert from 'node:assert/strict';

let historicalContext;
const request = { targetId: 'oven/phase', rulesVersion: 'rules-v4', requiredContext: { start: 0, end: 100 } };

describe('canonical historical source coverage', () => {
    before(async () => {
        ({ default: historicalContext } = await import('../../../src/application/segmentState/historicalContext.js'));
    });

    it('intersects contiguous certified coverage from every mandatory source', async () => {
        const archive = { async timelineSnapshot(targetId, bounds) {
            assert.equal(targetId, request.targetId);
            assert.deepEqual(bounds, { from: 0, to: 100 });
            return { position: 7, segments: [], lineage: [], markup: [] };
        } };
        const sources = new Map([
            ['power', async () => { return { coverage: [{ start: 0, end: 40 }, { start: 40, end: 100 }], points: ['power'] }; }],
            ['health', async () => { return { coverage: [{ start: 10, end: 60 }, { start: 70, end: 100 }], points: ['health'] }; }]
        ]);
        const read = historicalContext({ archive, rules: { 'rules-v4': ['power', 'health'] }, sources });
        const snapshot = await read(request);
        assert.deepEqual(snapshot.coverage, [{ start: 10, end: 60 }, { start: 70, end: 100 }]);
        assert.equal(snapshot.position, 7);
        assert.deepEqual(snapshot.inputs, { power: ['power'], health: ['health'] });
    });

    it('refuses to claim completeness when a mandatory source has no coverage or the rule is unknown', async () => {
        const archive = { async timelineSnapshot() { return { position: 7, segments: [], lineage: [], markup: [] }; } };
        const sources = new Map([['power', async () => { return { coverage: [], points: [123] }; }]]);
        const read = historicalContext({ archive, rules: { 'rules-v4': ['power', 'health'] }, sources });
        assert.deepEqual((await read(request)).coverage, []);
        assert.deepEqual((await read({ ...request, rulesVersion: 'unknown' })).coverage, []);
    });
});
