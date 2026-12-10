import deadline from '../../infrastructure/streams/deadline.js';

async function loadCheckpoint(store, targetId, recover, controller, timeoutMs) {
    const { signal } = controller;
    const loading = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        const checkpoint = await store.readTarget(targetId);
        signal.throwIfAborted();
        await recover(checkpoint, { signal });
    });
    await deadline(loading, timeoutMs, 'Target state recovery', error => { controller.abort(error); });
    signal.throwIfAborted();
}

/** A candidate restores authoritative state before exposing its target fence. */
export default function targetLeadership({ store, targetId, recover, recoveryTimeoutMs = 10000 }) {
    if (typeof recover !== 'function' || !Number.isSafeInteger(recoveryTimeoutMs) || recoveryTimeoutMs < 1) {
        throw new TypeError('Target writer requires a recovery callback and a positive timeout');
    }
    const state = { token: null, closed: false, flight: null, recovery: null };

    function clearRecovery() { state.recovery = null; }

    async function restore() {
        const candidate = await store.claimTarget(targetId);
        if (!candidate) { return null; }
        const controller = new AbortController();
        state.recovery = controller;
        try {
            if (state.closed) { controller.abort(); }
            await loadCheckpoint(store, targetId, recover, controller, recoveryTimeoutMs);
            return await store.renewTarget(targetId, candidate);
        } catch (error) {
            await store.release(candidate);
            throw error;
        } finally { clearRecovery(); }
    }

    function setToken(token) {
        state.token = token;
        return state.closed ? null : token;
    }

    return {
        token() { return state.closed ? null : state.token; },
        refresh() {
            if (state.closed) { return Promise.resolve(null); }
            state.flight ??= Promise.resolve().then(() => {
                return state.token ? store.renewTarget(targetId, state.token) : restore();
            }).then(setToken, error => {
                setToken(null);
                throw error;
            }).finally(() => { state.flight = null; });
            return state.flight;
        },
        async stop() {
            state.closed = true;
            state.recovery?.abort();
            await state.flight?.catch(() => { return undefined; });
            const { token } = state;
            state.token = null;
            if (token) { await store.release(token); }
        }
    };
}
