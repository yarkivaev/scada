import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import statusWatch from '../../../src/infrastructure/management/statusWatch.js';

function terminal({ isRaw = false } = {}) {
    const input = new PassThrough();
    input.isRaw = isRaw;
    input.setRawMode = function setRawMode(raw) {
        input.isRaw = raw;
    };
    const output = new PassThrough();
    output.columns = 96;
    output.rows = 30;
    let printed = '';
    output.on('data', chunk => {
        printed += chunk;
    });
    return { input, output, printed: () => { return printed; } };
}

function watching(tty, fetchSnapshot, { interval = 10_000, getSelectionCount } = {}) {
    const rendered = [];
    const done = statusWatch({
        ...tty,
        fetchSnapshot,
        interval,
        getSelectionCount,
        render(snapshot, options) {
            rendered.push({ snapshot, ...options });
            return `Dashboard ${options.selection} ${options.detail}`;
        }
    });
    return { done, rendered };
}

async function until(predicate) {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
        await delay(5); // eslint-disable-line no-await-in-loop
    }
    assert.ok(predicate(), 'expected event did not occur');
}

describe('management status watch', () => {
    it('navigates with terminal keys, repaints on resize and restores terminal state on q', async () => {
        const tty = terminal();
        const snapshot = Symbol('opaque snapshot');
        const { done, rendered } = watching(tty, async () => { return snapshot; });
        try {
            assert.deepEqual(rendered[0], { snapshot: undefined, selection: 0, detail: false, columns: 96, rows: 30 });
            await until(() => { return rendered.at(-1).snapshot === snapshot; });
            assert.deepEqual(rendered[1], { snapshot, selection: 0, detail: false, columns: 96, rows: 30 });
            assert.equal(tty.input.isRaw, true);

            tty.input.write('\x1b[B\x1b[B\r\x1b[A');
            await until(() => { return rendered.at(-1).selection === 1 && rendered.at(-1).detail; });
            tty.input.write('\x1b');
            await until(() => { return !rendered.at(-1).detail; });
            tty.output.columns = 110;
            tty.output.rows = 24;
            tty.output.emit('resize');
            assert.deepEqual(rendered.at(-1), { snapshot, selection: 1, detail: false, columns: 110, rows: 24 });
        } finally {
            tty.input.write('q');
            await done;
        }
        assert.equal(tty.input.isRaw, false);
        assert.equal(tty.input.listenerCount('data'), 0);
        assert.equal(tty.output.listenerCount('resize'), 0);
        assert.ok(tty.printed().includes('\x1b[?25l'));
        assert.ok(tty.printed().includes('\x1b[HDashboard 1 false'));
        assert.ok(tty.printed().includes('\x1b[?25h'));
    });

    it('keeps the selection on existing rows when the row count is supplied', async () => {
        const tty = terminal();
        let rows = 2;
        const { done, rendered } = watching(tty, async () => { return { rows }; }, {
            interval: 15,
            getSelectionCount(snapshot) { return snapshot.rows; }
        });
        try {
            await until(() => { return rendered.at(-1)?.snapshot !== undefined; });
            tty.input.write('\x1b[B\x1b[B\x1b[B');
            assert.equal(rendered.at(-1).selection, 1);
            tty.input.write('\x1b[A');
            assert.equal(rendered.at(-1).selection, 0);
            tty.input.write('\x1b[B');
            rows = 1;
            await until(() => { return rendered.at(-1).snapshot.rows === 1; });
            assert.equal(rendered.at(-1).selection, 0);
        } finally {
            tty.input.write('q');
            await done;
        }
    });

    it('keeps the last good snapshot through failures and clears the error after recovery', async () => {
        const tty = terminal();
        const disconnected = new Error('connection dropped');
        let requests = 0;
        let active = 0;
        let peak = 0;
        const { done, rendered } = watching(tty, async () => {
            requests += 1;
            active += 1;
            peak = Math.max(peak, active);
            await delay(20);
            active -= 1;
            if (requests === 2) {
                throw disconnected;
            }
            return `snapshot ${requests}`;
        }, { interval: 5 });
        try {
            await until(() => { return rendered.length >= 4; });
            assert.deepEqual(rendered.slice(1, 4).map(({ snapshot, error }) => { return [snapshot, error]; }), [
                ['snapshot 1', undefined], ['snapshot 1', disconnected], ['snapshot 3', undefined]
            ]);
            assert.equal(peak, 1);
        } finally {
            tty.input.write('q');
            await done;
        }
    });

    it('aborts an in-flight request on Ctrl-C and preserves an already-raw terminal', async () => {
        const tty = terminal({ isRaw: true });
        let signal;
        let complete;
        const { done, rendered } = watching(tty, options => {
            ({ signal } = options);
            return new Promise(resolve => { complete = resolve; });
        }, { interval: 5 });

        await until(() => { return complete; });
        tty.input.write('\x03');
        await done;
        assert.equal(signal.aborted, true);
        complete('late snapshot');
        await delay(15);
        assert.deepEqual(rendered.map(({ snapshot }) => { return snapshot; }), [undefined]);
        assert.equal(tty.input.isRaw, true);
    });
});
