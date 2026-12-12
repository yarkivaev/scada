import assert from 'node:assert/strict';
import { advanceStreamPosition, resumeStreamOffset } from '../../../src/application/streamProcessing/index.js';

import { streamResumeAnchor } from '../../../src/application/streamProcessing/streamCursor.js';

const position = { sourceId: 'collector/icht2', incarnation: 'pilot-journal-a', nextOffset: '9007199254740993' };
const broker = { ...position, firstOffset: '9007199254740992', nextOffset: '9007199254741031' };

describe('RabbitMQ Stream recovery positions', () => {
    it('validates the resume range without rounding 64-bit offsets', () => {
        assert.equal(resumeStreamOffset(position, broker), position.nextOffset);
        assert.equal(resumeStreamOffset({ ...position, nextOffset: broker.nextOffset }, broker), broker.nextOffset);
        assert.throws(() => { resumeStreamOffset({ ...position, nextOffset: '9007199254741032' }, broker); },
            { code: 'STREAM_POSITION_OUT_OF_RANGE' });
        assert.throws(() => { resumeStreamOffset({ ...position, nextOffset: '9007199254740991' }, broker); },
            { code: 'STREAM_HISTORY_EXPIRED' });
        assert.throws(() => { resumeStreamOffset(position, { ...broker, incarnation: 'pilot-journal-b' }); },
            { code: 'STREAM_IDENTITY_CHANGED' });
    });

    it('reconstructs the broker and event witness from a durable checkpoint', () => {
        assert.equal(streamResumeAnchor({ ...position, nextOffset: '0' }), undefined);
        assert.throws(() => { streamResumeAnchor(position); }, { code: 'STREAM_ANCHOR_REQUIRED' });
        assert.deepEqual(streamResumeAnchor({ ...position, lastAppliedEventId: 'publisher-event' }), {
            offset: '9007199254740992', eventId: 'publisher-event', incarnation: position.incarnation
        });
    });

    it('advances over sparse offsets only while the whole delivered prefix is durable', () => {
        const deliveries = [
            { offset: '9007199254740995', durable: true },
            { offset: '9007199254740997', durable: false },
            { offset: '9007199254741002', durable: true }
        ];
        assert.deepEqual(advanceStreamPosition(position, deliveries), { ...position, nextOffset: '9007199254740996' });
        assert.deepEqual(advanceStreamPosition(position, [{ ...deliveries[0], durable: false }, ...deliveries.slice(1)]), position);
        deliveries[1].durable = true;
        assert.deepEqual(advanceStreamPosition(position, deliveries), { ...position, nextOffset: '9007199254741003' });
        assert.throws(() => { advanceStreamPosition(position, [...deliveries].reverse()); }, { code: 'STREAM_ORDER_VIOLATION' });
    });
});
