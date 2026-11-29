/**
 * In-memory durable-style queue with max-length and drop-head overflow.
 * Models RabbitMQ x-max-length / x-overflow=drop-head for tests and local drains.
 *
 * @param {number} maxLength - maximum ready messages retained
 * @returns {object} queue with publish/take/ack/nack/depth/dropped
 */
export default function boundedQueue(maxLength) {
    const ready = [];
    let held = null;
    let dropped = 0;
    return Object.freeze({
        depth() {
            return ready.length + (held === null ? 0 : 1);
        },
        ready() {
            return ready.length;
        },
        dropped() {
            return dropped;
        },
        publish(message) {
            ready.push(message);
            while (ready.length > maxLength) {
                ready.shift();
                dropped += 1;
            }
        },
        take() {
            if (held !== null) {
                throw new Error('boundedQueue already holds an unacked message');
            }
            if (ready.length === 0) {
                return null;
            }
            held = ready.shift();
            return held;
        },
        ack() {
            held = null;
        },
        nack() {
            if (held === null) {
                return;
            }
            ready.unshift(held);
            held = null;
        }
    });
}
