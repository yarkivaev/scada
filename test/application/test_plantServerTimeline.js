import assert from 'assert';
import { timelineSegmentDestination } from '../../src/application/plantServer.js';

describe('plantServer timeline', function() {
    it('binds the live HMI bus to every routing key on the segment exchange', function() {
        assert.equal(
            timelineSegmentDestination,
            '/exchange/scada.segments/#',
            'HMI STOMP missed HistoryBus segments that shovel already received'
        );
    });
});

it('uses an existing queue for managed timeline updates and reads alerts from PostgreSQL', async () => {
    const { siteSubscriptionDestinations } = await import('../../src/application/plantServer.js');
    const managed = { predeclared: true, timelineDestination: '/amq/queue/site-timeline' };
    assert.deepEqual(siteSubscriptionDestinations(managed), {
        timelineDestination: managed.timelineDestination, alertDestination: null
    });
    assert.throws(() => { siteSubscriptionDestinations({ predeclared: true }); }, /predeclared/u);
});
