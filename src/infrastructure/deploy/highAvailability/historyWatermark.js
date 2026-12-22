import http from 'node:http';
import { jsonResponse, route, routes } from '@yarkivaev/simple-server';
import { createEdgeApi } from '../../http/edge/edgeApi.js';

/** Observation and segment ends stored for every configured machine. */
export async function fromPool(pool) {
    const machines = (await pool.query('SELECT DISTINCT machine FROM history_topics')).rows.map((row) => { return row.machine; });
    if (!machines.length) { return { observationMs: 0, segmentEndMs: 0 }; }
    const obs = await pool.query(
        `SELECT COALESCE(min(mx), 0)::bigint AS ms FROM (
            SELECT COALESCE((SELECT max(time_ms) FROM history_observations o WHERE o.machine = m.machine), 0) AS mx
            FROM unnest($1::text[]) AS m(machine)) t`,
        [machines]
    );
    const seg = await pool.query(
        `SELECT COALESCE((EXTRACT(EPOCH FROM max(end_time)) * 1000)::bigint, 0) AS ms FROM segments WHERE kind = 'phase' AND machine = ANY($1)`,
        [machines]
    );
    return { observationMs: Number(obs.rows[0].ms), segmentEndMs: Number(seg.rows[0].ms) };
}

/** Observation and segment ends this process already stored. */
export function watermark(history, pool) {
    if (typeof history?.watermark === 'function') { return history.watermark(); }
    if (pool) { return fromPool(pool); }
    return Promise.resolve({ observationMs: 0, segmentEndMs: 0 });
}

/** GET /v1/history/watermark for the restored home's classify loop. */
export function watermarkRoute(history, basePath = '/v1') {
    return route('GET', `${basePath}/history/watermark`, async (req, res) => {
        jsonResponse(await watermark(history)).send(res);
    });
}

/** History API plus the failback watermark. */
export default function historyApi(dataAccess, options) {
    const inner = createEdgeApi(dataAccess, options);
    const admission = options.segmentAdmission ? [route('GET', '/v1/history/admission', (_req, res) => {
        jsonResponse(options.segmentAdmission()).send(res);
    })] : [];
    const api = routes([watermarkRoute(dataAccess.history), ...admission, ...inner.list()], { requestTimeoutMs: options.requestTimeoutMs });
    const server = http.createServer((req, res) => { return api.handle(req, res); });
    return { start() { server.listen(options.port); }, stop() { server.close(); } };
}
