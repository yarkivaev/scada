import { createHash } from 'node:crypto';
import transaction from './segmentArchiveTransaction.js';

function digest(key, bytes) {
    return createHash('sha256').update(key).update('\0').update(bytes).digest('hex');
}

async function persist(client, { key, value }) {
    const bytes = Buffer.from(value, 'base64');
    const hash = digest(key, bytes);
    await client.query(`INSERT INTO segment_command_records(entry_key,payload,digest)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [key, bytes, hash]);
    const { rows: [record] } = await client.query('SELECT payload,digest FROM segment_command_records WHERE entry_key=$1', [key]);
    if (record?.digest !== hash || !record.payload.equals(bytes)) { throw new Error('Command archive conflict'); }
}

// Use one authoritative PostgreSQL database for the full lifetime of an etcd prefix.
// A restored backup behind the etcd marker cannot certify a negative lookup.
export default function segmentCommandArchive(pool) {
    return {
        save(root, previous, token, entries) {
            return transaction(pool, async client => {
                await client.query('SET LOCAL synchronous_commit = on');
                const result = await client.query(`INSERT INTO segment_command_batches(token,target_root)
                    SELECT $1,$2 WHERE $3::uuid IS NULL OR EXISTS (
                        SELECT 1 FROM segment_command_batches WHERE token=$3 AND target_root=$2)`, [token, root, previous ?? null]);
                if (result.rowCount !== 1) { throw new Error('Command archive behind'); }
                for (const entry of entries) {
                    // Check each immutable value on the same connection before certifying the batch.
                    // eslint-disable-next-line no-await-in-loop
                    await persist(client, entry);
                }
            });
        },
        async read(key, token) {
            const { rows: [row] } = await pool.query(`SELECT b.target_root,r.payload,r.digest FROM segment_command_batches b
                LEFT JOIN segment_command_records r ON r.entry_key=$1 WHERE b.token=$2`, [key, token]);
            if (!row || !key.startsWith(`${row.target_root}/`)) { throw new Error('Command archive behind'); }
            if (row.payload === null) { return null; }
            if (digest(key, row.payload) !== row.digest) { throw new Error('Command archive corrupt'); }
            return JSON.parse(row.payload.toString());
        }
    };
}
