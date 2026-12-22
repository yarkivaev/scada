import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';

// A block belongs to one topic. Timestamps never pass through a JS Date.
function validate({ observedAtUs, valueBits }) {
    if (!Number.isSafeInteger(observedAtUs) || observedAtUs < 0 || typeof valueBits !== 'string' ||
        !/^[0-9a-f]{16}$/u.test(valueBits) || !Number.isFinite(Buffer.from(valueBits, 'hex').readDoubleBE())) {
        throw new Error('Invalid metric point');
    }
}

export function metricBlock(rows) {
    if (!rows.length || rows.length > 65536) { throw new Error('Invalid metric block size'); }
    const data = Buffer.alloc(rows.length * 16);
    let previous = -1;
    rows.forEach((row, index) => {
        validate(row);
        if (row.observedAtUs <= previous) { throw new Error('Unordered metric block'); }
        data.writeBigUInt64LE(BigInt(row.observedAtUs - previous), index * 8);
        data.write(row.valueBits, (rows.length + index) * 8, 8, 'hex');
        previous = row.observedAtUs;
    });
    return { body: deflateRawSync(data, { level: 1 }), checksum: createHash('sha256').update(data).digest('hex') };
}

export function unpackMetrics({ body, checksum }) {
    const data = inflateRawSync(body, { maxOutputLength: 1048576 });
    if (!data.length || data.length % 16 || createHash('sha256').update(data).digest('hex') !== checksum) {
        throw new Error('Damaged metric block');
    }
    let previous = -1;
    return Array.from({ length: data.length / 16 }, (unused, index) => {
        const observedAtUs = previous + Number(data.readBigUInt64LE(index * 8));
        const start = data.length / 2 + index * 8;
        const point = { observedAtUs, valueBits: data.toString('hex', start, start + 8) };
        validate(point);
        if (observedAtUs <= previous) { throw new Error('Invalid metric order'); }
        previous = observedAtUs;
        return point;
    });
}

function numeric(point) { return Buffer.from(point.valueBits, 'hex').readDoubleBE(); }

export function combineMetrics(existing, incoming, policy) {
    if (!['first', 'max'].includes(policy)) { throw new Error('Missing metric policy'); }
    const conflicts = [];
    const values = new Map(existing.map(row => { return [row.observedAtUs, row]; }));
    for (const point of incoming) {
        validate(point);
        const before = values.get(point.observedAtUs);
        if (before && before.valueBits !== point.valueBits) { conflicts.push({ before, point }); }
        if (!before || (policy === 'max' && numeric(point) > numeric(before))) { values.set(point.observedAtUs, point); }
    }
    return { conflicts, rows: [...values.values()].sort((a, b) => { return a.observedAtUs - b.observedAtUs; }) };
}
