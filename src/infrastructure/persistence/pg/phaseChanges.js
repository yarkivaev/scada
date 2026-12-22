const channel = 'scada_phase_correction';

export function notifyPhaseChange(client, machine) {
    return client.query('SELECT pg_notify($1,$2)',[channel,machine]);
}

function release(state) {
    const {connection} = state;
    if (!connection) { return; }
    state.connection = undefined;
    connection.off('notification',state.receive);
    connection.off('error',state.retry);
    connection.release(true);
}

function retry(state) {
    release(state);
    if (!state.stopped && !state.reconnect) {
        state.reconnect = setTimeout(() => {
            state.reconnect = undefined;
            void state.connect();
        },1000);
        state.reconnect.unref?.();
    }
}

async function bind(state, client) {
    state.connection = client;
    client.on('notification',state.receive);
    client.on('error',state.retry);
    await client.query(`LISTEN ${channel}`);
    if (state.connection !== client) { return; }
    if (state.subscribed) { Object.keys(state.buses).forEach(state.refresh); }
    state.subscribed = true;
}

async function connect(state) {
    let client;
    try {
        client = await state.pool.connect();
        if (state.stopped) { client.release(); }
        else { await bind(state,client); }
    } catch {
        if (!client || state.connection === client) { state.retry(); }
    }
}

/** A database notification is delivered only after the correction commits. */
export function watchPhaseChanges(pool, buses) {
    const state = {pool,buses};
    state.refresh = (machine) => {
        if (Object.hasOwn(buses,machine)) { buses[machine].emit({type:'changed'}); }
    };
    state.receive = (event) => {
        if (event.channel === channel) { state.refresh(event.payload); }
    };
    state.retry = () => { retry(state); };
    state.connect = () => { return connect(state); };
    void state.connect();
    return {
        stop() {
            state.stopped = true;
            clearTimeout(state.reconnect);
            release(state);
        }
    };
}
