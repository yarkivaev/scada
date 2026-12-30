import { setImmediate as defer } from 'node:timers/promises';
import controlStore from '../../../application/control/controlStore.js';

function encoded(value) { return Buffer.from(value).toString('base64'); }

function revision(value) {
    return typeof value === 'string' && /^[1-9][0-9]{0,18}$/u.test(value) && BigInt(value) <= 9223372036854775807n;
}

// The store drops the report key. Check the association before handing off a
// filtered view. Never retain values from unrelated keys or expose the client.
function reportIds(rows, root, high) {
    const seen = new Set();
    const path = `${root}/reports/`;
    const ids = [];
    for (const row of rows) {
        const key = Buffer.from(row.key, 'base64').toString('utf8');
        if (!key.startsWith(`${root}/`) || encoded(key) !== row.key || seen.has(key) ||
            !revision(row.mod_revision) || BigInt(row.mod_revision) > BigInt(high) ||
            key === `${root}/assignments/__proto__`) { return null; }
        seen.add(key);
        if (key.startsWith(path)) { ids.push(key.slice(path.length)); }
    }
    return ids;
}

function metadata(root, route, body, result, startedAt) {
    const at = Date.now();
    const high = result?.header?.revision;
    if (route !== '/v3/kv/range' || body.key !== encoded(`${root}/`) || body.range_end !== encoded(`${root}0`) ||
        Object.keys(body).length !== 2 || !revision(high) || at < startedAt ||
        (result.more !== undefined && result.more !== false) || !Array.isArray(result.kvs) || !result.kvs.length ||
        (result.count !== undefined && result.count !== String(result.kvs.length))) { return null; }
    const ids = reportIds(result.kvs, root, high);
    return ids && { revision: high, startedAt, at, ids };
}

function firstRead(call, prefix, submit) {
    const root = (prefix ?? '/scada/control').replace(/\/$/u, '');
    const capture = {};
    const store = controlStore(async (route, body) => {
        const startedAt = Date.now();
        const response = await call(route, body);
        try { capture.stamp = metadata(root, route, body, response, startedAt); } catch { capture.stamp = null; }
        return response;
    }, prefix, { assignmentsOnly: true });
    return async () => {
        try {
            const view = await store.read();
            if (capture.stamp) { submit(capture.stamp, view); }
            return view;
        } finally { delete capture.stamp; }
    };
}

async function deliver(state, observe, stamp, { assignments, reports }) {
    const { ids, revision: high, startedAt, at } = stamp;
    if (state.stopped || ids.length !== reports.length ||
        !ids.every((id, index) => { return id.length > 0 && id === reports[index]?.nodeId; })) { return; }
    try {
        // Detach before the read returns. Only bounded in-memory preparation is synchronous.
        const view = structuredClone({ assignments, reports });
        await defer();
        if (!state.stopped) { await observe({ revision: high, startedAt, at, view }); }
    } catch {
        // The optional trusted callback cannot change reconciliation health.
    }
}

/** The managed classifier runs serially. Only its first read per cycle is eligible. */
export function assignmentProjection({ call, prefix, read, classify, onAssignmentSnapshot }) {
    if (typeof onAssignmentSnapshot !== 'function') { return { read, classify }; }
    const state = { stopped: false, first: false, pending: null };
    const project = firstRead(call, prefix, (stamp, view) => {
        if (state.stopped || state.pending) { return; }
        state.pending = deliver(state, onAssignmentSnapshot, stamp, view).finally(() => { state.pending = null; });
    });
    return {
        classify(run) {
            return classify(() => {
                state.first = !state.stopped && !state.pending;
                return run();
            });
        },
        read() {
            if (!state.first) { return read(); }
            state.first = false;
            return project();
        },
        stop() {
            state.stopped = true;
            return state.pending;
        }
    };
}
