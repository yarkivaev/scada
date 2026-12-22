const queueFields = {
    pending: 'pending_items', bytes: 'pending_bytes', maxBytes: 'limit_bytes',
    recordLimit: 'limit_items', droppedRecords: 'dropped_items_total', droppedBytes: 'dropped_bytes_total'
};

function measured(value) {
    return Number.isFinite(value) && value >= 0;
}

function taskMetrics(lines, task) {
    if (typeof task.taskId !== 'string' || !task.taskId.length || task.taskId.length > 200) {
        return;
    }
    const label = task.taskId.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
    if (/[\r]/u.test(label)) { return; }
    const suffix = `{task="${label}"}`;
    lines.push(`scada_collector_running${suffix} ${Number(task.state === 'running')}`);
    lines.push(`scada_collector_failed${suffix} ${Number(task.state === 'failed' || task.health === 'failed')}`);
    for (const [event, stamp] of [['read', task.lastRead], ['delivery', task.lastDelivery]]) {
        if (measured(stamp)) {
            lines.push(`scada_collector_last_${event}_timestamp_seconds${suffix} ${stamp / 1000}`);
        }
    }
}

/** Report only timestamps supplied by the task. A read is not proof of remote receipt. */
export function collectorMetrics(state) {
    const lines = [];
    const ready = state.initialized === true && !state.fatal && !state.stopping;
    lines.push(`scada_collector_initialized ${Number(ready)}`);
    for (const task of state.tasks) { taskMetrics(lines, task); }
    for (const [key, metric] of Object.entries(queueFields)) {
        const value = state.delivery?.[key];
        if (measured(value)) { lines.push(`scada_collector_spool_${metric} ${value}`); }
    }
    return `${lines.join('\n')}\n`;
}
