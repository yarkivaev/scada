import assert from 'node:assert/strict';
import decisionProjection from '../../../../src/application/siteRuntime/decisionProjection.js';

describe('Transactional operator decision projection', function () {
    const machine = 'line-1';
    const payload = JSON.stringify({ machine, start: 10, user: 'operator', tags: ['review'], event_id: 'evt1' });
    it('claims, applies and audits once on the same session', async function () {
        const calls = [];
        let fingerprint;
        const db = { query(sql, args) {
            calls.push(sql);
            if (sql.startsWith('SELECT')) { return { rows: [{ fingerprint }] }; }
            if (sql.includes('broker_event_receipts')) {
                if (fingerprint) { return { rowCount: 0 }; }
                fingerprint = args[2];
            }
            return { rowCount: 1 };
        } };
        await decisionProjection(db, machine, payload);
        await decisionProjection(db, machine, payload);
        assert.equal(calls.filter(sql => { return sql.startsWith('UPDATE segments'); }).length, 1);
        assert.equal(calls.filter(sql => { return sql.includes('INTO user_decisions'); }).length, 1);
    });
    it('records an authoritative journal decision without applying a second edit', async function () {
        const calls = [];
        await decisionProjection({ query(sql) { calls.push(sql); return { rowCount: 1 }; } }, machine, payload, { auditOnly: true });
        assert.equal(calls.length, 2);
        assert.match(calls[1], /INTO user_decisions/u);
    });
});
