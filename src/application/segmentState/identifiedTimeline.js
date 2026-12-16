import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import { byIdentity, families } from '../../infrastructure/persistence/pg/phaseIdentity.js';
import { serialSegmentTransaction } from '../../infrastructure/persistence/pg/segmentWriteFence.js';
import { commandError } from './segmentCommand.js';
import { assertEdit, jsonValue, originOf } from './phaseFamily.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
function valid(id) {
    if (typeof id !== 'string' || !uuid.test(id)) { throw commandError('INVALID_ANNOTATION', 'UUID required'); }
    return id;
}

function key(row, pending) {
    return jsonDigest([row.name, Number(row.start_time), Number(row.duration) === 0 ? null : Number(row.end_time),
        ...pending ? [] : [jsonValue(row.tags, []), jsonValue(row.properties, {})]]);
}

function descriptor(row, group, pending) {
    if (!group) { return null; }
    const { rows, segmentId, revision, targetRevision } = group;
    const index = rows.findIndex(item => { return Number(item.start_time) === Number(row.start_time); });
    if (index < 0 || key(rows[index], pending) !== key(row, pending)) { return null; }
    return { segmentId, revision, targetRevision, pieceIndex: index, pieceCount: rows.length };
}

async function localIndex(pool, machine, rows, pending) {
    const starts = [...new Set(rows.map(row => { return pending ? Number(row.start_time) : originOf(row); }).filter(Number.isSafeInteger))];
    const groups = await families(pool, machine, starts.map(time => { return new Date(time); }));
    const result = new Map();
    for (const group of groups.values()) {
        for (const part of group?.rows ?? []) {
            result.set(key(part, pending), descriptor(part, group, pending));
        }
    }
    return result;
}

function command(machine, input, audit) {
    const { segmentId, commandId } = input;
    if (input.start !== undefined || input.phase !== undefined || !Number.isSafeInteger(input.targetRevision)) {
        throw commandError('INVALID_ANNOTATION', 'A UUID edit must use the current revision without legacy identifiers');
    }
    const fingerprint = jsonDigest([machine, input, audit.id ?? audit.displayName]);
    return { machine, segmentId: valid(segmentId), commandId: valid(commandId), fingerprint };
}

async function replay(client, { machine, commandId, segmentId, fingerprint }) {
    const { rows: [row] } = await client.query(
        'SELECT fingerprint FROM phase_edit_receipt WHERE machine=$1 AND command_id=$2', [machine, commandId]);
    if (!row) { return null; }
    if (row.fingerprint !== fingerprint) { throw commandError('COMMAND_ID_REUSED', 'Command ID reused'); }
    return { status: 'updated', segmentId, commandId };
}

function localPort(pool, machine, apply) {
    return {
        index(rows, pending) { return localIndex(pool, machine, rows, pending); },
        replay(input, audit) { return replay(pool, command(machine, input, audit)); },
        async rowById(id) {
            const family = await byIdentity(pool, machine, valid(id));
            return family?.rows[0] ?? null;
        },
        update(input, audit) {
            const request = command(machine, input, audit);
            const { segmentId, commandId, fingerprint } = request;
            return serialSegmentTransaction(pool, machine, async client => {
                const saved = await replay(client, request);
                if (saved) { return saved; }
                const family = await byIdentity(client, machine, segmentId, true);
                assertEdit(family, input, Date.now());
                await client.query(`INSERT INTO phase_edit_receipt(machine,command_id,segment_id,fingerprint,decision)
                    VALUES($1,$2,$3,$4,$5)`, [machine, commandId, segmentId, fingerprint, JSON.stringify({
                    input, audit, before: family.rows.map(row => {
                        return { start: row.start_time, end: row.end_time, tags: row.tags, properties: row.properties };
                    })
                })]);
                await apply(client, family.rows[0], input, { ...audit, segmentId, commandId });
                return { status: 'updated', commandId, segmentId };
            });
        }
    };
}

function remotePort(owner, machine) {
    const cache = new Map();
    const url = `${owner.baseUrl.replace(/\/$/u, '')}/machines/${encodeURIComponent(machine)}/segments`;
    const headers = { 'Content-Type': 'application/json', ...(owner.token && { Authorization: `Bearer ${owner.token}` }) };
    async function send(query, body) {
        const response = await (owner.fetch ?? fetch)(url + query, { headers, signal: AbortSignal.timeout(body ? 15000 : 4000),
            ...(body && { method: 'PATCH', body: JSON.stringify(body) }) });
        if (!response.ok) {
            const code = ({409:'STALE_ENTITY',400:'INVALID_ANNOTATION'})[response.status] ?? 'WRITER_REQUIRED';
            throw commandError(code, 'The timeline owner refused this request');
        }
        return response.json();
    }
    return {
        async index(rows, pending) {
            const now = Date.now();
            const missing = rows.filter(row => { return !(cache.get(key(row, pending))?.expires > now); });
            if (!missing.length) { return new Map(rows.map(row => {
                const hash = key(row, pending);
                return [hash, cache.get(hash).descriptor];
            })); }
            const times = rows.map(row => { return Number(row.start_time); });
            const query = new URLSearchParams({ phaseIndex: pending ? 'pending' : 'list',
                from: new Date(Math.min(...times)).toISOString(), to: new Date(Math.max(...times)).toISOString() });
            try {
                const index = new Map((await send(`?${query}`)).identities);
                if (cache.size + index.size > 5000) { cache.clear(); }
                for (const [hash, info] of index) {
                    cache.set(hash, { descriptor:info, expires:now + 15000 });
                }
                return index;
            }
            catch { return new Map(); }
        },
        forward(input, audit) {
            command(machine, input, audit);
            return send('', { ...input, operatorId: audit.id });
        }
    };
}

export default function identifiedTimeline({ machine, timeline, pool, owners, apply, requireIdentity = true }) {
    const owner = owners?.resolve(machine);
    const remote = owner?.kind === 'edge';
    const port = remote ? remotePort(owner, machine) : localPort(pool, machine, apply);
    async function read(rows, pending, onlyIndex = false) {
        const phases = rows.filter(row => { return (row.kind ?? 'phase') === 'phase'; });
        const index = await port.index(phases, pending);
        if (onlyIndex) { return [...index]; }
        return rows.map(row => {
            if ((row.kind ?? 'phase') !== 'phase') { return row; }
            const info = index.get(key(row, pending));
            return info ? { ...row, ...info, ...(pending && { id: info.segmentId }) } : { ...row, identityUnavailable:true };
        });
    }
    return { ...timeline, identified: port, requireIdentity,
        async phaseIndex(range, pending) {
            if (remote) { return []; }
            return read(await (pending ? timeline.pending() : timeline.list({ ...range, kinds: ['phase'] })), pending, true);
        },
        async list(range) { return read(await timeline.list(range), false); },
        async pending() { return read(await timeline.pending(), true); }
    };
}
