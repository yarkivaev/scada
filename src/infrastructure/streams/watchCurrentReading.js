import { intervalSource } from '@yarkivaev/source-to-sink';

/** Poll the current reading for value changes and refresh on optional invalidation events. */
export default function watchCurrentReading({ read, intervalMs, onReading, subscribe }) {
    let active = true;
    let lastValue;
    async function emit(force) {
        try {
            const { timestamp, value, unit } = await read();
            if (!active || (!force && lastValue === value)) { return; }
            lastValue = value;
            await onReading({ timestamp, value, unit });
        } catch {
            // A read failure leaves the watch available for the next refresh.
        }
    }

    const poll = intervalSource(intervalMs, { accept() { return emit(false); } });
    const subscription = subscribe?.(() => {
        if (active) { void emit(true); }
    });
    void poll.start();
    return {
        cancel() {
            if (!active) { return; }
            active = false;
            void poll.stop().catch(() => { return undefined; });
            subscription?.cancel();
        }
    };
}
