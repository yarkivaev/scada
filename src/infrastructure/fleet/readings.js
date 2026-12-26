async function readState(base, machine, request) {
    const url = new URL(`/api/v1/machines/${encodeURIComponent(machine)}/state`, base);
    try {
        const response = await request(url, { signal: AbortSignal.timeout(6000), redirect: 'error' });
        if (!response.ok) { return null; }
        const { items } = await response.json();
        return new Map(items.filter(item => { return item.found === true && typeof item.timestamp === 'string'; })
            .map(item => { return [item.key, Date.parse(item.timestamp)]; }));
    } catch { return null; }
}

function ages(keys, readings, now) {
    if (!keys.length || !readings) { return null; }
    const missing = [];
    const recorded = [];
    for (const key of keys) {
        const time = readings.get(key);
        if (Number.isFinite(time) && time <= now) { recorded.push(time); }
        else { missing.push(key); }
    }
    const oldest = recorded.length ? Math.min(...recorded) : null;
    return { at: now, expected: keys.length, missing, oldest, newest: recorded.length ? Math.max(...recorded) : null };
}

// A Site state may come from a remote owner. It never proves Central persistence.
export async function siteReadings(report, origin, readingScope, request = fetch, clock = Date.now) {
    if (!origin) { return report; }
    const base = new URL(origin);
    if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
        throw new Error('Expected a Site HTTPS origin without credentials.');
    }
    const machines = new Map();
    const rows = await Promise.all(report.streams.map(async row => {
        const { machine: id, keys } = readingScope(row.stream);
        if (keys.length && !machines.has(id)) { machines.set(id, readState(base, id, request)); }
        const readings = await machines.get(id);
        return { ...row, site: ages(keys, readings, clock()) };
    }));
    return { ...report, siteOrigin: base.origin, streams: rows };
}
