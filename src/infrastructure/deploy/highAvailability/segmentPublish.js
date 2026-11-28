import amqp from 'amqplib';

/** Durable confirm publisher for admitted segment bodies. */
export default function segmentPublish(url, queue) {
    if (typeof url !== 'string' || url.length === 0 || typeof queue !== 'string' || queue.length === 0) {
        throw new TypeError('Segment admit destination required');
    }
    let channel = null;
    return {
        async start() {
            const connection = await amqp.connect(url);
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
