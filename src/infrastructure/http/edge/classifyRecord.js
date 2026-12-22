/**
 * Polls the controller copy of assignments/classify-record.
 *
 * A failed fetch keeps the last snapshot. The first failure stays unread so
 * the site-server cannot elect itself.
 *
 * @param {string} url - GET /record on the local classify gate
 * @param {function} load - fetch-like function
 * @returns {{snapshot: function, refresh: function, start: function}} store
 *
 * @example
 *   const store = classifyRecord('http://edge-classify:8091/record')
 */
export default function classifyRecord(url, load = fetch) {
    let snapshot = { ready: false, value: {} };
    async function refresh() {
        try {
            const response = await load(url);
            if (!response.ok) { return snapshot; }
            snapshot = { ready: true, value: await response.json() };
            return snapshot;
        } catch {
            return snapshot;
        }
    }
    function start(delay) {
        const timer = setInterval(() => { refresh().catch(() => { return snapshot; }); }, delay);
        refresh().catch(() => { return snapshot; });
        return { stop() { clearInterval(timer); } };
    }
    return { snapshot() { return snapshot; }, refresh, start };
}
