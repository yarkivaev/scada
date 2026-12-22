async function flush(windows, pending, poster, clock, options) {
    // Drain older operations before sealing more samples; failed delivery applies backpressure.
    async function drain() {
        await [...pending.values()].reduce(async (previous, item) => {
            await previous;
            await poster(item);
            pending.delete(item.key);
            await options.persist?.();
        }, Promise.resolve());
    }
    await drain();
    const backup = Object.fromEntries(Object.entries(windows).map(([key, window]) => { return [key, window.snapshot?.()]; }));
    const items = Object.values(windows).flatMap((window) => { return window.seal(clock()); });
    if (items.length > options.maxPending) {
        Object.entries(windows).forEach(([key, window]) => { window.restore?.(backup[key]); });
        throw new Error(`${options.label} pending capacity exceeded`);
    }
    items.forEach((item) => { pending.set(item.key, item); });
    await options.persist?.();
    await drain();
}


function validate(windows, poster, clock, { parse, name, label, maxPending }) {
    if (!windows || typeof windows !== 'object') { throw new Error(`${name} requires a windows map`); }
    if (typeof poster !== 'function') { throw new Error(`${name} requires a poster function`); }
    if (typeof clock !== 'function') { throw new Error(`${name} requires a clock function`); }
    if (typeof parse !== 'function') { throw new TypeError(`${name} requires a frame parser`); }
    if (!Number.isSafeInteger(maxPending) || maxPending < 1) { throw new TypeError(`Invalid ${label} pending capacity`); }
}

/** Feed decoded observations into per-source windows and publish their sealed events in order. */
export default function windowPublication(windows, poster, clock, {
    parse, persist, restorePending = structuredClone, maxPending = 1000, label = 'Window publisher', name = 'windowPublication',
    missingWindow = (source) => { return `no window for source ${source}`; }
}) {
    validate(windows, poster, clock, { parse, name, label, maxPending });
    const pending = new Map();
    const lifecycle = { flushing: false };
    return {
        accept(machine, frame) {
            const window = windows[machine];
            if (!window) {
                throw new Error(missingWindow(machine));
            }
            const value = parse(frame);
            if (value === undefined) {
                return;
            }
            window.accept({ ts: clock(), value });
        },
        snapshot() {
            return { version: 1, windows: Object.fromEntries(Object.entries(windows).map(([machine, window]) => {
                return [machine, window.snapshot()];
            })), pending: structuredClone([...pending.values()]) };
        },
        restore(saved) {
            if (saved?.version !== 1 || !Array.isArray(saved.pending) || saved.pending.length > maxPending
                || Object.keys(saved.windows ?? {}).sort().join() !== Object.keys(windows).sort().join()) {
                throw new Error(`${label} watch state incompatible or capacity exceeded`);
            }
            Object.entries(windows).forEach(([machine, window]) => { window.restore(saved.windows[machine]); });
            pending.clear();
            saved.pending.forEach((item) => { pending.set(item.key, restorePending(item)); });
        },
        async flush() {
            if (lifecycle.flushing) { throw new Error(`${label} flush already running`); }
            lifecycle.flushing = true;
            try { await flush(windows, pending, poster, clock, { persist, maxPending, label }); }
            finally { Object.assign(lifecycle, { flushing: false }); }
        }
    };
}
