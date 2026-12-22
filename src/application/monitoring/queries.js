export function select(metric, key, values) {
    const names = values.map(item => { return item.replaceAll('.', '[.]'); });
    return `${metric}{${key}=~"${names.join('|') || 'a^'}"}`;
}

export function missing(metric, key, values, seconds) {
    return values.map(item => {
        return `absent_over_time(${metric}{${key}="${item}"}[${seconds}s])`;
    }).join(' or ');
}

export function signals(profile) {
    function node(metric) { return select(metric, 'instance', profile.nodes); }
    function tablet(metric) { return select(metric, 'device', profile.devices); }
    function vote(metric) { return select(metric, 'member', profile.voters).replace('}', ',cluster_role="control"}'); }
    const fs = node('node_filesystem_avail_bytes').replace('}', ',fstype=~"ext4|xfs|btrfs|zfs"}');
    const size = fs.replace('avail_bytes', 'size_bytes');
    const age = `time() - max by(device) (${tablet('tablet_last_seen_seconds')})`;
    const pressure = `rate(${node('node_pressure_memory_waiting_seconds_total')}[5m])`;
    const missingNodes = missing('node_memory_MemTotal_bytes', 'instance', profile.nodes, profile.freshness);
    const healthy = `(${vote('scada_etcd_healthy')} == 1) and (time() - ${vote('scada_etcd_sample_timestamp_seconds')} <= ${profile.freshness})`;
    return {
        fs, age, pressure, tablet, node, vote, missingNodes,
        votes: `(count(count by(member) (${healthy})) or vector(0))`,
        free: `100 * ${fs} / ${size}`,
        memory: `100 * ${node('node_memory_MemAvailable_bytes')} / ${node('node_memory_MemTotal_bytes')}`,
        remaining: `(${fs} - 0.1 * ${size}) / (-deriv(${fs}[1h]) > 0)`,
        nodes: `(count(count by(instance) (time() - timestamp(${node('node_memory_MemTotal_bytes')}) <= ${profile.freshness})) or vector(0))`,
        offline: `(${age} > ${profile.freshness}) or ${missing('tablet_last_seen_seconds', 'device', profile.devices, profile.freshness) || 'vector(0) > 1'}`
    };
}
