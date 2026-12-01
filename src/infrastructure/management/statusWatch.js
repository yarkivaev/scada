import { emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';

function terminal(input, output, { press, resize, stop }) {
    const keys = new PassThrough();
    const { isRaw, readableFlowing } = input;
    emitKeypressEvents(keys);
    keys.on('keypress', press);

    function read(chunk) {
        keys.write(chunk);
    }

    return {
        open() {
            input.setRawMode?.(true);
            output.write('\x1b[?1049h\x1b[?25l');
            input.on('data', read);
            input.on('end', stop);
            output.on('resize', resize);
            input.resume();
        },
        close() {
            input.off('data', read);
            input.off('end', stop);
            output.off('resize', resize);
            keys.off('keypress', press);
            keys.destroy();
            if (!readableFlowing) {
                input.pause();
            }
            input.setRawMode?.(Boolean(isRaw));
            output.write('\x1b[?25h\x1b[?1049l');
        }
    };
}

function watchView(render, output, getSelectionCount) {
    let selection = 0;
    let lastRow = Infinity;
    let detail = false;
    let snapshot;
    let error;

    return {
        update(result) {
            if (Object.hasOwn(result, 'snapshot')) {
                ({ snapshot } = result);
                lastRow = Math.max(0, (getSelectionCount?.(snapshot) ?? Infinity) - 1);
                selection = Math.min(lastRow, selection);
            }
            ({ error } = result);
        },
        draw() {
            const options = { selection, detail, columns: output.columns ?? 80, rows: output.rows };
            const frame = render(snapshot, error === undefined ? options : { ...options, error });
            output.write(`\x1b[H${frame.replace(/\r?\n/gu, '\x1b[K\r\n')}\x1b[J`);
        },
        navigate(key) {
            switch (key.name) {
                case 'up': selection = Math.max(0, selection - 1); break;
                case 'down': selection = Math.min(lastRow, selection + 1); break;
                case 'return':
                case 'enter': detail = !detail; break;
                case 'escape': detail = false; break;
                default: return false;
            }
            return true;
        }
    };
}

async function snapshotResult(fetchSnapshot, signal) {
    try {
        return { snapshot: await fetchSnapshot({ signal }) };
    } catch (error) {
        return { error };
    }
}

// Keep terminal input live while a snapshot is in flight. A single timeout
// schedules the next request only after the current request has settled.
export default async function statusWatch({ fetchSnapshot, render, getSelectionCount, input = process.stdin,
    output = process.stdout, interval = 5000 }) {
    const controller = new AbortController();
    const watch = Promise.withResolvers();
    const view = watchView(render, output, getSelectionCount);
    let timer;

    function draw() {
        try {
            view.draw();
        } catch (error) {
            watch.reject(error);
        }
    }

    async function refresh() {
        const result = await snapshotResult(fetchSnapshot, controller.signal);
        if (!controller.signal.aborted) {
            try {
                view.update(result);
                view.draw();
                timer = setTimeout(refresh, interval);
            } catch (error) {
                watch.reject(error);
            }
        }
    }

    const screen = terminal(input, output, {
        press(character, key) {
            if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
                watch.resolve();
            } else if (view.navigate(key)) {
                draw();
            }
        },
        resize: draw,
        stop: watch.resolve
    });

    try {
        screen.open();
        view.draw();
        void refresh();
        await watch.promise;
    } finally {
        controller.abort();
        clearTimeout(timer);
        screen.close();
    }
}
