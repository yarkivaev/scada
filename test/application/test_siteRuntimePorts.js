import assert from 'node:assert/strict';
import { centralOperatorsUpdate, edgeOperatorsUpdate, historyCapabilities, historySettings, measurementTopic, operationEventSink, operatorFieldStore, reconcileOperationSnapshot } from '../../src/application/siteRuntime/index.js';

describe('generic site runtime ports', function() {
    it('preserves custom operator fields and updates the local catalog only after central PATCH succeeds', async function() {
        const record = { id: 7, displayName: 'Operator', role: 'auditor' };
        const calls = [];
        const central = centralOperatorsUpdate({
            async patchJson(path, fields) {
                calls.push(['patch', path, fields]);
                return record;
            },
            async getJson(path) {
                calls.push(['pull', path]);
                return { items: [{ ...record, cardUid: 'card', firstName: 'Test', lastName: 'Operator' }] };
            }
        }, '/fixture');
        const edge = edgeOperatorsUpdate({ replace(rows) { calls.push(['cache', rows[0].role]); } }, central);
        assert.equal((await edge.update(7, { role: 'auditor' })).role, 'auditor');
        assert.deepEqual(calls, [
            ['patch', '/fixture/operators/7', { role: 'auditor' }],
            ['pull', '/fixture/operators'],
            ['cache', 'auditor']
        ]);
    });

    it('loads an authoritative snapshot before publishing removals in order', async function() {
        const calls = [];
        const operations = {
            upsert() { assert.fail('accept owns writes'); },
            async listForMachine(machine, kind, range) {
                calls.push(['list', machine, kind, range]);
                return [{ key: 'keep' }, { key: 'drop' }];
            },
            async remove(machine, key) {
                calls.push(['remove', machine, key]);
                return { machine, kind: 'measurement', key };
            }
        };
        const publish = (event) => { calls.push([event.type, event.key]); };
        await reconcileOperationSnapshot({ operations, publish, machine: 'unit', kind: 'measurement', range: {} }, {
            rows: [{ id: 'keep' }], key(row) { return row.id; }, accept(row) { calls.push(['accept', row.id]); }
        });
        assert.deepEqual(calls, [['accept', 'keep'], ['list', 'unit', 'measurement', {}], ['remove', 'unit', 'drop'], ['deleted', 'drop']]);
    });

    it('rejects malformed SQL relation identifiers before opening a query', function() {
        const pool = { query() { assert.fail('invalid relation reached PostgreSQL'); } };
        assert.throws(() => { return operatorFieldStore(pool, { schema: 'public;', table: 'fields', field: 'name' }); },
            /Invalid PostgreSQL identifier/u);
    });

    it('returns the single matching namespace topic and rejects ambiguity', function() {
        assert.equal(measurementTopic('unit', 'power', {}, ['mill/unit/sensors/power']), 'mill/unit/sensors/power');
        assert.throws(() => {
            return measurementTopic('unit', 'power', {}, ['a/unit/power', 'b/unit/power']);
        }, /unknown key power/u);
    });

    it('does not enable history with an incompatible protocol or a second receiver', function() {
        assert.deepEqual(historyCapabilities('telemetry', 'unsupported').historyProtocols, []);
        assert.equal(historySettings({ LOCAL_HISTORY_ENABLED: 'false' }), null);
        assert.throws(() => {
            return historySettings({ LOCAL_HISTORY_ENABLED: 'true', HISTORY_AMQP_ENABLED: 'true' });
        }, /second raw PostgreSQL receiver/u);
    });

    it('normalizes the stored operation and publishes the original only after a committed write', async function() {
        const result = [];
        const item = { machine: 'unit', kind: 'measurement', key: '1', payload: {}, trace: 'kept by publisher' };
        const sink = operationEventSink({
            async upsert(row) { result.push(row); }
        }, async (event) => { result.push(event); });
        await sink.accept(item);
        assert.equal(Object.hasOwn(result[0], 'trace'), false);
        assert.equal(result[1], item);
    });
});
