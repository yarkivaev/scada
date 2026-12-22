import { build } from './stompAlertsLogic.js';

/** Project committed alerts by PostgreSQL ID, including after a site restart. */
export default function persistedAlertRefresh(hydrate, { items, bus }, intervalMs) {
    const ids = new Set();
    let timer;
    let stopped = false;

    async function refresh() {
        const rows = await hydrate.listUnacknowledged({});
        if (stopped) { return; }
        const pending = new Set(rows.map(({ id }) => { return String(id); }));
        for (const row of rows) {
            const id = String(row.id);
            if (!ids.has(id)) {
                const alert = build(row);
                ids.add(id);
                items.push(alert);
                bus.emit({ type: 'created', alert });
            }
        }
        items.forEach((alert, index) => {
            if (ids.has(alert.id) && !pending.has(alert.id) && !alert.acknowledged) {
                const acknowledged = { ...alert, acknowledged: true };
                items[index] = acknowledged;
                bus.emit({ type: 'acknowledged', alert: acknowledged });
            }
        });
    }
    function schedule() {
        if (stopped || !intervalMs) { return; }
        timer = setTimeout(async () => {
            try { await refresh(); }
            catch (error) { process.stderr.write(`[scada] alert refresh failed: ${error.message}\n`); }
            schedule();
        }, intervalMs);
        timer.unref();
    }
    return {
        start() {
            items.forEach(({ id }) => { ids.add(id); });
            schedule();
        },
        refresh,
        stop() {
            stopped = true;
            clearTimeout(timer);
        }
    };
}
