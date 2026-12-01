import assert from 'node:assert/strict';
import statusDashboard from '../../../src/application/management/statusDashboard.js';

const context = {
    name: 'line', state: 'degraded',
    members: [{ name: 'archive', state: 'ready' }, { name: 'reader', state: 'unknown', error: 'API timeout\u001b' }],
    components: [{ id: 'archive/deployment/archive', state: 'ready' }]
};
const profile = {
    groups: { line: { sites: [{ name: 'archive', role: 'Archive' }, { name: 'reader', role: 'Collector' }],
        flows: [{ from: 'reader', to: 'archive', kind: 'telemetry', streams: 9 }] } }
};

describe('terminal status dashboard', () => {
    it('summarizes real readiness, declared topology and unavailable observations', () => {
        const text = statusDashboard({ status: { contexts: [context] }, profile });
        assert.match(text, /SCADA \/ line.*DEGRADED/u);
        assert.match(text, /1\/2 sites ready.*1\/1 components ready/u);
        assert.match(text, /archive.*Archive.*ready.*1\/1/u);
        assert.match(text, /reader.*Collector.*unknown/u);
        assert.match(text, /reader -> archive.*telemetry \(9\)/u);
        assert.match(text, /Queues.*not configured/u);
        assert.match(text, /API timeout\\u\{1b\}/u);
        assert.doesNotMatch(text, /deployment\/archive/u);
    });

    it('opens one site with its components, routes and observations', () => {
        const text = statusDashboard({ status: { contexts: [context] }, profile, load: {
            brokers: [{ site: 'archive', queues: [{ name: 'outbox', ready: 3, unacked: 2, ackRate: 5 }] }],
            metrics: [{ site: 'archive', metrics: [{ name: 'Archive freshness', value: 2, unit: 's' },
                { name: 'rabbitmq-queue-ready', value: 9, unit: 'messages', resource: '/:outbox' }] }]
        } }, { selection: 0, detail: true });
        assert.match(text, /archive.*DETAILS/u);
        assert.match(text, /deployment\/archive.*ready/u);
        assert.match(text, /reader -> archive/u);
        assert.match(text, /ready 3.*unacked 2.*ack\/s 5/u);
        assert.match(text, /Archive freshness.*2 s/u);
        assert.doesNotMatch(text, /ready 9/u);
    });

    it('ranks RabbitMQ readiness metrics as queues when no native queues are available', () => {
        function ready(resource, value) { return { name: 'rabbitmq-queue-ready', resource, value, unit: 'messages' }; }
        const snapshot = { status: { contexts: [context] }, profile, load: { metrics: [
            { site: 'archive', metrics: [ready('/:first', 1), ready('primary:waiting', 17), ready('/:empty', 0)] },
            { site: 'reader', metrics: [ready('/:outbound', 4), { name: 'rabbitmq-queue-ready', unit: 'messages', error: 'unavailable' }] },
            { site: 'other', metrics: [ready('/:outside', 20)] }
        ] } };
        const overview = statusDashboard(snapshot);
        assert.match(overview, /Queues\n {2}ready 17\s+archive\/primary:waiting\n {2}ready 4\s+reader\/\/:outbound\n {2}ready 1\s+archive\/\/:first/u);
        assert.doesNotMatch(overview, /Queues.*not configured|outside/u);
        const detail = statusDashboard(snapshot, { selection: 0, detail: true });
        assert.match(detail, /Queues[\s\S]*ready 0\s+archive\/\/:empty/u);
        assert.doesNotMatch(detail, /outbound/u);
        assert.match(detail, /Metrics[\s\S]*rabbitmq-queue-ready/u);
    });

    it('keeps rows within a narrow viewport and surfaces refresh failures', () => {
        const text = statusDashboard({ status: { contexts: [context] }, profile }, {
            columns: 45, selection: 5, detail: false, error: new Error('cannot refresh\u001b')
        });
        assert.ok(text.split('\n').every((line) => { return [...line].length <= 45; }));
        assert.match(text, /cannot refresh\\u\{1b\}/u);
        assert.match(text, /^> reader/mu);
    });
});
