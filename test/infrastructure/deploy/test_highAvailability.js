import assert from 'node:assert/strict';
import { brokerOwnership, classifierFederation, compileClassifierRules, federationOwnership, reconciliationBundle, shovelsFor } from '../../../src/infrastructure/deploy/highAvailability/index.js';

const rules = {
    brokerPruning: { sourcePrefix: 'factory.', outboxPattern: '^factory\\..+\\.outbox$', shovelSuffix: '-to-archive' },
    groups: [{ id: 'mix', preference: ['alpha', 'beta'], keys: ['temperature.#'] }],
    mesh: {
        originCopies: ['beta'], exchange: 'telemetry', meshExchange: 'telemetry.mesh', sharedQueue: 'calculations',
        groupQueuePrefix: 'calc.', upstreamPrefix: 'mirror-', policy: 'mirror'
    }
};

describe('declarative high-availability reconciliation', function() {
    it('expands one writer and one watermark endpoint across its declared nodes', function() {
        const { local, watermarkUrls } = compileClassifierRules({
            ...rules,
            workloads: [{ name: 'mix-writer', groups: ['mix'], nodes: ['alpha', 'beta'] }],
            watermarks: [{ url: 'http://fixture.invalid/watermark', nodes: ['alpha', 'beta'] }]
        });
        assert.deepEqual(local, { alpha: { mix: [{ name: 'mix-writer' }] }, beta: { mix: [{ name: 'mix-writer' }] } });
        assert.deepEqual(watermarkUrls, { alpha: 'http://fixture.invalid/watermark', beta: 'http://fixture.invalid/watermark' });
    });

    it('uses configured exchanges, policy, origins and routes', function() {
        const results = classifierFederation('beta', { alpha: 'amqp://alpha', beta: 'amqp://beta' }, rules);
        assert.equal(results.policies[0].pattern, '^telemetry\\.mesh$');
        assert.equal(results.parameters[0].name, 'mirror-alpha');
        assert.deepEqual(results.bindings.map(({ source, destination }) => { return [source, destination]; }), [
            ['telemetry', 'telemetry.mesh'], ['telemetry.mesh', 'calculations'], ['telemetry.mesh', 'calc.mix']
        ]);
        assert.equal(federationOwnership(rules).ownsPolicy({ name: 'mirror' }), true);
    });

    it('captures the queue on the declared home and arms a pending holder', function() {
        const record = { mix: { active: 'alpha', pending: 'beta' } };
        const [shovel] = shovelsFor(record, { alpha: 'amqp://alpha', beta: 'amqp://beta' }, 'amqp://cloud', rules);
        assert.equal(shovel.value['src-queue'], 'calc.mix');
        assert.equal(new URL(shovel.value['dest-uri']).host, 'beta');
    });

    it('prunes only configured queue bindings and shovels', function() {
        const owns = brokerOwnership({ queues: [{ name: 'factory.live' }] }, rules, ['old-transfer']);
        assert.equal(owns.ownsBinding({ source: 'factory.mesh', destination_type: 'queue', destination: 'factory.live' }), true);
        assert.equal(owns.ownsBinding({ source: 'factory.mesh', destination_type: 'queue', destination: 'factory.old.outbox' }), true);
        assert.equal(owns.ownsBinding({ source: 'foreign', destination_type: 'queue', destination: 'factory.live' }), false);
        assert.equal(owns.ownsShovel({ name: 'old-transfer', value: { 'src-queue': 'factory.live' } }), true);
        assert.equal(owns.ownsShovel({ name: 'new-to-archive', value: { 'src-queue': 'foreign' } }), false);
    });

    it('ships only relative dependencies present in the old-image mount', function() {
        const { files } = reconciliationBundle(rules, { apply: true, catalogSecret: 'fixture' });
        assert.deepEqual(JSON.parse(files['rules.json']), rules);
        const scripts = Object.entries(files).filter(([name]) => { return name.endsWith('.js'); });
        for (const [name, body] of scripts) {
            for (const { groups } of body.matchAll(/from '\.\/(?<dependency>[^']+\.js)'/gu)) {
                assert.ok(files[groups.dependency], `${name} requires unmounted dependency ${groups.dependency}`);
            }
        }
    });
});
