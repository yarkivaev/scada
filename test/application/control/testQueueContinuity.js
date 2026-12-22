import assert from 'node:assert/strict';

describe('queue change continuity proofs', () => {
    it('requires a healthy boolean result and a fresh producer-side timestamp for each protected path', async () => {
        const { default: queueContinuity } = await import('../../../src/application/control/queueContinuity.js');
        const samples = { collect: [100, '1'], 'collect-updated': [100, '99'],
            recalc: [100, '1'], 'recalc-updated': [100, '10'],
            archive: [100, '0'], 'archive-updated': [100, '99'] };
        const query = async (expression) => { return [{ value: samples[expression] }]; };
        const check = queueContinuity(query, { clock: () => {return 100000} });
        const result = await check({ proofs: {
            collection: { valid: 'collect', timestamp: 'collect-updated' },
            recalculation: { valid: 'recalc', timestamp: 'recalc-updated' },
            central: { valid: 'archive', timestamp: 'archive-updated' }
        } });
        assert.deepEqual(result, { collection: true, recalculation: false, central: false, observedAt: { collection: 99000 } });
        assert.deepEqual(await check({}), { collection: false, recalculation: false, central: false, observedAt: {} });
    });
});
