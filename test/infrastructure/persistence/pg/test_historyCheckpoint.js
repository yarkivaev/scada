import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { classifierClaim, classifierPage, configureClassifier } from '../../../../src/infrastructure/persistence/pg/historyCheckpoint.js';
import { assertPredecessor, assertScopedWork, scopedReplay, transitionPolicy } from '../../../../src/infrastructure/persistence/pg/historyTransition.js';

describe('classifier history pages', function() {
    it('does not reject a first-page retry that omitted the stored envelope', async function() {
        const pool = {
            async query() {
                return { rowCount: 1, rows: [{
                    classifier_checkpoint: null, started: true,
                    from_ms: '1000', until_ms: '5000', cursor_ms: null, end_ms: '9000'
                }] };
            }
        };
        const row = await classifierClaim(pool, 'см-α', {
            workId: 'work-α', workToken: 'token-α', from: 1000, until: 5000, cursor: null, end: null
        });
        assert.equal(Number(row.end_ms), 9000, 'a stored envelope still conflicted a first-page retry');
    });
    it('does not reject a first page after unstarted work grew past the fetched until', async function() {
        const pool = {
            async query() {
                return { rowCount: 1, rows: [{
                    classifier_checkpoint: null, started: false,
                    from_ms: '941', until_ms: '8124', cursor_ms: null, end_ms: null
                }] };
            }
        };
        const row = await classifierClaim(pool, 'см-ж', {
            workId: 'work-ж', workToken: 'token-ж', from: 941, until: 5741, cursor: null, end: null
        });
        assert.equal(Number(row.until_ms), 8124, 'a grown unstarted bucket still conflicted its fetched claim');
    });
    it('does not split a page on an invalidated checkpoint', async function() {
        const statements = [];
        const pool = {
            async query(sql) {
                statements.push(sql);
                return { rowCount: 0, rows: [] };
            }
        };
        await classifierPage(pool, 'см-α', { from: 1000, until: 5000, next: null, end: 5000 }, 'key-α');
        assert.match(statements.join('\n'), /AND valid AND time_ms BETWEEN/u,
            'classifierPage still split on invalidated checkpoints');
    });
});

describe('classifier history registration', function () {
    it('rejects an implicit key change before writing history state', async function () {
        const statements = [];
        const client = {
            async query(sql) {
                statements.push(sql);
                return { rowCount: 1, rows: [{ classifier_key: 'prior' }] };
            }
        };
        await assert.rejects(configureClassifier(client, 'machine-a', 'candidate'),
            { statusCode: 409 });
        assert.equal(statements.length, 1);
    });

    it('reuses ordinary same-key registration without resetting work or checkpoints', async function () {
        const statements = [];
        const client = {
            async query(sql) {
                statements.push(sql);
                return { rowCount: 1, rows: [{ classifier_key: 'prior' }] };
            }
        };
        await configureClassifier(client, 'machine-a', 'prior');
        assert.doesNotMatch(statements.join(' '), /DELETE|UPDATE history_work/u);
    });
});

function transitionFixture({ blocked = '', row = { classifier_key: 'prior' }, action = 'activate', missingEnd = false } = {}) {
    const statements = [];
    const client = {
        async query(sql, args) {
            statements.push({ sql, args });
            if (sql.includes('FROM history_classifiers')) { return { rows: [row], rowCount: 1 }; }
            return { rows: [], rowCount: Number(Boolean(blocked && sql.includes(blocked))) };
        }
    };
    const source = { async read(machine, from) {
        return { items: missingEnd && from === 8000 ? [] : [{ time: from }] };
    } };
    const policy = transitionPolicy({ machine: 'machine-a', fromKey: 'prior', toKey: 'candidate',
        from: 2000, until: 8000, action }, 1);
    return { statements, client, source, options: { policy, cutoff: 1000, timeScale: 1 } };
}

describe('operator-scoped classifier replay', function () {
    it('authenticates the retained predecessor without skipping any later observation', async function () {
        const digest = createHash('sha256').update(JSON.stringify([1990, [['power', 0]]])).digest('hex');
        const approval = { at: 1990, observationDigest: digest, state: { count: 3 } };
        const parameters = { machine: 'machine-a', fromKey: 'prior', toKey: 'candidate', from: 2000, until: 8000, action: 'activate' };
        const parsed = transitionPolicy({ ...parameters, predecessor: approval }, 1);
        assert.deepEqual(parsed.predecessor, approval);
        assert.throws(() => { transitionPolicy({ ...parameters, predecessor: { ...approval, at: 2000 } }, 1); }, /adjacent/u);
        const data = [{ time: 1990, channel: 'power', value: 0 }];
        const source = { async read(machine, from, until) {
            assert.deepEqual([machine, from, until], ['machine-a', 1990, 1999]);
            return { items: data };
        } };
        await assertPredecessor(source, 'machine-a', 2000, parsed.predecessor);
        data[0].value = 1;
        await assert.rejects(assertPredecessor(source, 'machine-a', 2000, parsed.predecessor), /observations changed/u);
        data.push({ time: 1999, channel: 'power', value: 0 });
        await assert.rejects(assertPredecessor(source, 'machine-a', 2000, parsed.predecessor), /no longer borders/u);
    });

    it('registers just one bounded job without editing prior checkpoints, work, or tokens', async function () {
        const { statements, client, source, options } = transitionFixture();
        await configureClassifier(client, 'machine-a', 'candidate', source, options);
        const inserts = statements.filter(({ sql }) => { return sql.includes('INSERT INTO history_work'); });
        assert.equal(inserts.length, 1);
        assert.deepEqual(inserts[0].args.slice(1), ['machine-a', 2000, 8000]);
        const update = statements.find(({ sql }) => { return sql.includes('UPDATE history_classifiers'); });
        assert.deepEqual(update.args, ['machine-a', 'candidate', 'prior', inserts[0].args[0], 2000, 8000]);
        assert.doesNotMatch(statements.map(({ sql }) => { return sql; }).join(' '), /DELETE|UPDATE history_work/u);
    });

    for (const blocked of ['FROM history_admissions', 'FROM history_work', 'FROM segments']) {
        it(`refuses replay rejected by ${blocked} before changing history`, async function () {
            const { statements, client, source, options } = transitionFixture({ blocked });
            await assert.rejects(configureClassifier(client, 'machine-a', 'candidate', source, options), { statusCode: 409 });
            assert.doesNotMatch(statements.map(({ sql }) => { return sql; }).join(' '), /DELETE|INSERT|UPDATE/u);
        });
    }

    it('requires actual retained samples at both approved bounds', async function () {
        const { statements, client, source, options } = transitionFixture({ missingEnd: true });
        await assert.rejects(configureClassifier(client, 'machine-a', 'candidate', source, options), { statusCode: 409 });
        assert.doesNotMatch(statements.map(({ sql }) => { return sql; }).join(' '), /INSERT INTO history_work/u);
    });

    const boundedRow = { classifier_key: 'candidate', previous_classifier_key: 'prior',
        transition_work_id: 'operator-work', transition_from_ms: '2000', transition_until_ms: '8000' };

    it('rejects other work and keys, and does not requeue a completed bounded job on reconfigure', async function () {
        const scope = scopedReplay(boundedRow);
        assert.doesNotThrow(() => { assertScopedWork(scope, 'operator-work', 'candidate', 2000, 8000); });
        assert.throws(() => { assertScopedWork(scope, 'ordinary-work', 'candidate', 2000, 8000); }, { statusCode: 409 });
        assert.throws(() => { assertScopedWork(scope, 'operator-work', 'prior', 2000, 8000); }, { statusCode: 409 });
        assert.throws(() => { assertScopedWork(scope, 'operator-work', 'candidate', 2000, 8001); }, { statusCode: 409 });
        const { statements, client, source, options } = transitionFixture({ row: boundedRow });
        await configureClassifier(client, 'machine-a', 'candidate', source, options);
        assert.equal(statements.length, 1);
    });

    it('rolls back only the bounded job while keeping checkpoints and other work under both exact keys', async function () {
        const { statements, client, source, options } = transitionFixture({ row: boundedRow, action: 'rollback' });
        await configureClassifier(client, 'machine-a', 'prior', source, options);
        const deletion = statements.find(({ sql }) => { return sql.includes('DELETE FROM history_work'); });
        assert.deepEqual(deletion.args, ['operator-work', 'machine-a']);
        assert.doesNotMatch(statements.map(({ sql }) => { return sql; }).join(' '), /history_checkpoints|UPDATE history_work/u);
    });
});
