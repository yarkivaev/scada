import assert from 'node:assert/strict';
import operationPrefixes from '../../src/application/operationPrefixes.js';

describe('operation prefixes', () => {
    it('recalculates each affected machine once after a batch and ignores other kinds', async () => {
        const reads = [];
        const writes = [];
        const sample = { machine: 'unit-a', kind: 'event', key: 'one', payload: { value: 2 } };
        const store = {
            async listForMachine(machine, kind) { reads.push([machine, kind]); return [sample]; },
            async upsert(item) { writes.push(item); },
            async upsertMany() {}
        };
        const { wrap } = operationPrefixes({ kind: 'event', field: 'sum', fold(sum, row) { return sum + row.payload.value; } });
        await wrap(store).upsertMany([sample, { ...sample, key: 'two' }, { machine: 'unit-b', kind: 'unrelated' }]);
        assert.deepEqual(reads, [['unit-a', 'event']]);
        assert.deepEqual(writes.map(({ payload }) => { return payload; }), [{ value: 2, sum: 2 }]);
    });
});
