import amqp from 'amqplib';
import amqpSink from '../../streams/amqpSink.js';

/** Durable confirm publisher for admitted segment bodies. */
export default function segmentPublish(url, queue, { predeclared = false, connect = amqp.connect } = {}) {
    if (typeof url !== 'string' || url.length === 0 || typeof queue !== 'string' || queue.length === 0) {
        throw new TypeError('Segment admit destination required');
    }
    if (predeclared) {
        const sink = amqpSink(url, { connect });
        return {
            start() { return sink.start(); },
            active() { return sink.active(); },
            stop() { return sink.stop(); },
            write(body) {
                return sink.write([{ exchange: '', routingKey: queue, body: JSON.stringify(body),
                    options: { persistent: true, mandatory: true } }]);
            }
        };
    }
    let channel = null;
    return {
        async start() {
            const connection = await connect(url);
            const confirmed = await connection.createConfirmChannel();
            await confirmed.assertQueue(queue, { durable: true });
            channel = confirmed;
        },
        write(body) {
            const payload = Buffer.from(JSON.stringify(body));
            const current = channel;
            return new Promise((resolve, reject) => {
                current.sendToQueue(queue, payload, { persistent: true }, (error) => {
                    if (error) { reject(error); return; }
                    resolve();
                });
            });
        }
    };
}
