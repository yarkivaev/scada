function tag(value) {
    return JSON.stringify(String(value)).replace(/\\r/gu, '\\n');
}

function line(metric, labels, value) {
    const encoded = Object.entries(labels).map(([key, label]) => { return `${key}=${tag(label)}`; }).join(',');
    return `${metric}{${encoded}} ${value}`;
}

function scopeMetrics(scope, queues) {
    const { node, vhost, at, complete } = scope;
    const labels = { node, vhost };
    const dynamic = queues.filter(({ contract, state }) => {
        return contract.node === node && contract.vhost === vhost && !contract.bindings && state === 'degraded';
    }).length;
    return [
        line('scada_queue_observation_timestamp_seconds', labels, at / 1000),
        line('scada_queue_observation_complete', labels, Number(complete)),
        line('scada_queue_dynamic_degraded', labels, dynamic)
    ];
}

export default function queueMetrics({ scopes, queues, witnessAvailable }) {
    const local = scopes.flatMap((scope) => { return scopeMetrics(scope, queues); });
    const health = queues.filter(({ contract }) => { return Array.isArray(contract.bindings); }).map(({ contract, state, reason }) => {
        const { node, vhost, queue } = contract;
        return line('scada_queue_health', { node, vhost, queue, state, reason: reason ?? 'none' }, 1);
    });
    return [`scada_queue_assignment_witness_available ${Number(witnessAvailable === true)}`, ...local, ...health, ''].join('\n');
}
