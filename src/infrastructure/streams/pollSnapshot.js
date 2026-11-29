/** Periodically read and apply a snapshot, with at most one poll in flight. */
export default function pollSnapshot({ read, apply, onError, intervalMs }) {
    let running = false;
    const timer = setInterval(() => {
        if (running) { return; }
        running = true;
        Promise.resolve().then(read).then(apply).catch(onError).finally(() => { running = false; });
    }, intervalMs);
    timer.unref();
    return { stop() { clearInterval(timer); } };
}
