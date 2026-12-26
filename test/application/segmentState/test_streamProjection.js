import assert from 'node:assert/strict';
import { pgStreamProjection } from '../../../src/application/segmentState/index.js';

const after = { incarnation: 'one', offset: '9007199254740993', eventId: 'old' };
const row = { ...after, offset: '9007199254740995', eventId: 'next' };

function fixture() {
    const steps = [];
    const client = { query(sql) { steps.push(sql); }, release() { steps.push('release'); } };
    const settings = {
        pool: { connect() { return client; } }, incarnation: after.incarnation, stream: 'example',
        load(db, lock) { assert.equal(db, client); steps.push(lock ? 'lock' : 'read'); return after; },
        save(db, record) { assert.equal(db, client); assert.equal(record, row); steps.push('save'); return 1; },
        replay(options, window) { assert.deepEqual(window.after, after); return window.apply(row); }
    };
    return { steps, settings };
}

describe('Transactional stream projection', () => {
    it('allows sparse offsets and commits both writes before acknowledging', async () => {
        const { steps, settings } = fixture();
        const done = await pgStreamProjection(settings, () => { steps.push('project'); });
        assert.equal(done, false);
        assert.deepEqual(steps, ['read', 'release', 'BEGIN', 'lock', 'project', 'save', 'COMMIT', 'release']);
    });
    it('refuses a first delivery without a usable replay anchor', async () => {
        const { settings, steps } = fixture();
        settings.load = () => { return { incarnation: 'one', offset: null, eventId: null }; };
        settings.replay = (options, window) => { return window.apply({ ...row, eventId: null }); };
        await assert.rejects(pgStreamProjection(settings, assert.fail), /INVALID_STREAM_CURSOR/u);
        assert.deepEqual(steps.slice(-2), ['ROLLBACK', 'release']);
    });
    it('rolls back stale reads and failed cursor updates', async () => {
        const { steps, settings } = fixture();
        const stale = { ...settings, load(db, lock) { return lock ? row : after; } };
        await assert.rejects(pgStreamProjection(stale, assert.fail), /STALE_STREAM_CURSOR/u);
        assert.deepEqual(steps.slice(-2), ['ROLLBACK', 'release']);
        settings.save = () => { return 0; };
        await assert.rejects(pgStreamProjection(settings, () => {}), /MISSING_STREAM_CURSOR/u);
        assert.deepEqual(steps.slice(-2), ['ROLLBACK', 'release']);
        assert(!steps.includes('COMMIT'));
    });
});
