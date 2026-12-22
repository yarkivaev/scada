
function positive(value) {
    return ['number', 'string'].includes(typeof value) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function counters(committed, applied) {
    if (positive(committed) && positive(applied) && Number(committed) >= Number(applied)) {
        return { committed: Number(committed), applied: Number(applied) };
    }
    return undefined;
}

async function readMember(member, request) {
    function fetchPart(...args) { return Promise.resolve().then(() => { return request(member, ...args); }); }
    const [status, metrics] = await Promise.allSettled([
        fetchPart('/v3/maintenance/status', {}), fetchPart('/metrics')
    ]);
    const row = status.value ?? {};
    const text = metrics.value ?? '';
    const quota = Number(/^etcd_server_quota_backend_bytes (?<value>.+)$/mu.exec(text)?.groups.value);
    const proposals = counters(/^etcd_server_proposals_committed_total (?<value>.+)$/mu.exec(text)?.groups.value,
        /^etcd_server_proposals_applied_total (?<value>.+)$/mu.exec(text)?.groups.value);
    const raft = counters(row.raftIndex, row.raftAppliedIndex);
    const up = positive(quota) && positive(row.dbSize) && positive(row.dbSizeInUse)
        && Number(row.dbSizeInUse) <= Number(row.dbSize);
    return { member, row, quota, up, proposals, raft };
}

function detail({ up, quota, row, proposals, raft }, emit, high) {
    if (up) {
        emit('db_bytes', Number(row.dbSize));
        emit('live_bytes', Number(row.dbSizeInUse));
        emit('quota_bytes', quota);
        emit('quota_percent', (100 * Number(row.dbSize) / quota).toFixed(4));
    }
    if (proposals) {
        emit('proposal_committed', proposals.committed);
        emit('proposal_applied', proposals.applied);
        emit('proposal_lag', proposals.committed - proposals.applied);
    }
    if (raft) {
        emit('raft_index', raft.committed);
        emit('raft_applied_index', raft.applied);
        emit('raft_apply_lag', raft.committed - raft.applied);
        emit('raft_lag', high - raft.applied);
    }
}

function render(sample, high, successes, now, maxRaftLag) {
    const { member, row, up, raft } = sample;
    const lines = [];
    function emit(name, value) {
        lines.push(`scada_etcd_${name}{cluster_role="${member.role}",member="${member.node}"} ${value}`);
    }
    emit('up', Number(up));
    detail(sample, emit, high);
    if (up && raft) { successes.set(member.node, now); }
    emit('last_success_timestamp_seconds', successes.get(member.node) ?? 0);
    emit('sample_timestamp_seconds', now);
    emit('healthy', Number(Boolean(up && raft && high - raft.applied <= maxRaftLag
        && row.leader && row.leader !== '0' && !row.errors?.length && !row.isLearner)));
    return lines.join('\n');
}

export async function collectEtcd(peers, request, successes, maxRaftLag, clock = Date.now) {
    if (!Number.isSafeInteger(maxRaftLag) || maxRaftLag < 0 || !peers.length) {
        throw new RangeError('Expected members and a non-negative Raft lag budget');
    }
    const nodes = new Set();
    for (const { node, role } of peers) {
        if (![node, role].every(item => { return typeof item === 'string' && /^[a-zA-Z0-9_.-]+$/u.test(item); })
            || nodes.has(node)) {
            throw new Error('Invalid or duplicate member');
        }
        nodes.add(node);
    }
    const results = await Promise.all(peers.map(member => { return readMember(member, request); }));
    const high = Math.max(...results.map(result => { return result.raft?.committed ?? 0; }));
    const now = Math.floor(clock() / 1000);
    return results.map(result => { return render(result, high, successes, now, maxRaftLag); }).join('\n');
}
