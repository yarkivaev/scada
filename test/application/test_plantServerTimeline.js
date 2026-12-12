import assert from 'assert';
import { siteSubscriptionDestinations, timelineSegmentDestination } from '../../src/application/plantServer.js';

describe('plantServer timeline', function() {
    it('binds the live HMI bus to every routing key on the segment exchange', function() {
        assert.equal(
            timelineSegmentDestination,
            '/exchange/scada.segments/#',
            'HMI STOMP missed HistoryBus segments that shovel already received'
        );
    });
});

describe('plantServer alert subscriptions', function() {
    const managed = { predeclared: true, timelineDestination: '/amq/queue/site-timeline' };

    it('keeps live exchange alerts in legacy mode without an explicit alert destination', function() {
        assert.deepEqual(siteSubscriptionDestinations({}), {
            timelineDestination: '/exchange/scada.segments/#', alertDestination: '/exchange/scada.alerts'
        });
    });

    it('reads alerts from PostgreSQL by default in managed mode', function() {
        assert.deepEqual(siteSubscriptionDestinations(managed), {
            timelineDestination: '/amq/queue/site-timeline', alertDestination: null
        });
        assert.throws(() => { siteSubscriptionDestinations({ predeclared: true }); }, /predeclared/u);
    });

    it('uses a dedicated live alert queue when explicitly enabled in managed mode', function() {
        assert.deepEqual(siteSubscriptionDestinations({ ...managed, alertDestination: '/amq/queue/site-alerts' }), {
            timelineDestination: '/amq/queue/site-timeline', alertDestination: '/amq/queue/site-alerts'
        });
    });

    it('can opt into live queue alerts while keeping the legacy timeline exchange', function() {
        assert.deepEqual(siteSubscriptionDestinations({ alertDestination: '/amq/queue/site-alerts' }), {
            timelineDestination: '/exchange/scada.segments/#', alertDestination: '/amq/queue/site-alerts'
        });
    });

    it('rejects a dynamic or malformed alert destination in managed mode', function() {
        for (const alertDestination of ['/exchange/scada.alerts', '/amq/queue/', '/amq/queue/site alerts']) {
            assert.throws(() => { siteSubscriptionDestinations({ ...managed, alertDestination }); }, /alerts.*predeclared/u);
        }
    });

    it('rejects sharing an opt-in alert queue with the timeline', function() {
        for (const predeclared of [true, false]) {
            assert.throws(() => {
                siteSubscriptionDestinations({ ...managed, predeclared, alertDestination: '/amq/queue/site-timeline' });
            }, /alerts.*separate/u);
        }
    });

    it('rejects alternate RabbitMQ addresses for the same timeline queue in mixed mode', function() {
        const alertDestination = '/amq/queue/site%2Ftimeline';
        for (const timelineDestination of ['site%2Ftimeline', '/queue/site%2Ftimeline', '/reply-queue/site/timeline']) {
            assert.throws(() => {
                siteSubscriptionDestinations({ timelineDestination, alertDestination });
            }, /alerts.*separate/u);
        }
    });
});
