import relaySegmentJournal from '../../../application/segmentState/relaySegmentJournal.js';
import amqpSink from '../../streams/amqpSink.js';

/** Publish the committed journal to a queue prepared by the data flow controller. */
export default function segmentJournalAmqp({ url, exchange, routingKey, store, options }) {
    if (typeof exchange !== 'string' || typeof routingKey !== 'string' || Buffer.byteLength(routingKey) > 255) {
        throw new TypeError('A prepared AMQP route is required');
    }
    const sink = amqpSink(url, options);
    const drain = relaySegmentJournal({
        ...store,
        publish(event) {
            return sink.write([{ exchange, routingKey, body: JSON.stringify(event),
                options: { persistent: true, mandatory: true, contentType: 'application/json' } }]);
        }
    });
    return { start: sink.start, active: sink.active, stop: sink.stop, drain };
}
