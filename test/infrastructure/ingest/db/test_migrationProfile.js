import assert from 'assert';
import { migrationApplies, migrationSinkRunnable } from '../../../../src/infrastructure/ingest/db/migrationProfile.js';

describe('migrationApplies', function() {
    it('runs shared migrations on central and edge profiles', function() {
        const name = `V0099__shared_${Math.random()}.sql`;
        assert.strictEqual(migrationApplies(name, 'central'), true, 'central should apply V migrations');
        assert.strictEqual(migrationApplies(name, 'edge'), true, 'edge should apply V migrations');
    });

    it('runs E migrations only on edge profile', function() {
        const name = 'E0001__edge_metrics.sql';
        assert.strictEqual(migrationApplies(name, 'edge'), true, 'edge should apply E migrations');
        assert.strictEqual(migrationApplies(name, 'central'), false, 'central must skip E migrations');
    });

    it('runs C migrations only on central profile', function() {
        const name = 'C0001__central_drop_metrics.sql';
        assert.strictEqual(migrationApplies(name, 'central'), true, 'central should apply C migrations');
        assert.strictEqual(migrationApplies(name, 'edge'), false, 'edge must skip C migrations');
    });

    it('runs C0004 grants migration only with postgres admin url', function() {
        const name = 'C0004__central_operations_grants.sql';
        assert.strictEqual(migrationSinkRunnable(name), false, 'C0004 must not run as supervisor_sink');
    });

    it('runs C0005 operators grants migration only with postgres admin url', function() {
        const name = 'C0005__central_operators_grants.sql';
        assert.strictEqual(migrationSinkRunnable(name), false, 'C0005 must not run as supervisor_sink');
    });

    it('runs C0006 operators registration migration only with postgres admin url', function() {
        const name = 'C0006__central_operators_registration.sql';
        assert.strictEqual(migrationSinkRunnable(name), false, 'C0006 must not run as supervisor_sink');
    });

    it('runs C0007 segment delete grant only with postgres admin url', function() {
        const name = 'C0007__central_segment_replace_delete.sql';
        assert.strictEqual(migrationApplies(name, 'central'), true, 'central should apply C0007');
        assert.strictEqual(migrationSinkRunnable(name), false, 'C0007 must not run as supervisor_sink');
    });

    it('runs E0004 operations delete grant only with postgres admin url', function() {
        const name = 'E0004__edge_operations_delete.sql';
        assert.strictEqual(migrationApplies(name, 'edge'), true, 'edge should apply E0004');
        assert.strictEqual(migrationApplies(name, 'central'), false, 'central must skip E0004');
        assert.strictEqual(migrationSinkRunnable(name), false, 'E0004 must not run as supervisor_sink');
    });
    it('runs external-history grants only as the administrator on edge', function() {
        const name='E0012__external_history_grants.sql';
        assert.equal(migrationApplies(name,'edge'),true);
        assert.equal(migrationApplies(name,'central'),false);
        assert.equal(migrationSinkRunnable(name),false);
    });

    it('keeps staged correction grants out of the sink migration pass', function() {
        assert.equal(migrationSinkRunnable('E0014__history_correction_grants.sql'),false);
        assert.equal(migrationSinkRunnable('E0026__history_processor_properties_grants.sql'),false);
    });

    it('creates the classifier journal before the administrator grants access', function() {
        const schema = 'E0031__classifier_observation_journal.sql';
        const grants = 'E0032__classifier_observation_journal_grants.sql';
        assert.equal(migrationApplies(schema, 'edge'), true);
        assert.equal(migrationApplies(schema, 'central'), false);
        assert.equal(migrationSinkRunnable(schema), true);
        assert.equal(migrationSinkRunnable(grants), false);
    });

    it('creates the classifier late-input table before the administrator grants access', function() {
        assert.equal(migrationSinkRunnable('E0029__classifier_late_input.sql'), true);
        assert.equal(migrationSinkRunnable('E0030__classifier_late_input_grants.sql'), false);
    });

});

describe('classifier replay scope migration', function () {
    it('requires the edge table owner and does not run on a central database', function () {
        for (const migration of ['E0033__history_classifier_transition.sql','E0034__history_classifier_resume_boundary.sql']) {
            assert.equal(migrationApplies(migration, 'edge'), true);
            assert.equal(migrationApplies(migration, 'central'), false);
            assert.equal(migrationSinkRunnable(migration), false);
        }
    });
});
