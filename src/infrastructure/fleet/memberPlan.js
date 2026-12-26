function requireState(condition, message = 'Invalid membership plan') {
    if (!condition) { throw new Error(message); }
}

function id(value) {
    return typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value) && BigInt(value) < 2n ** 64n;
}

function fields(row, keys) {
    requireState(row && typeof row === 'object' && !Array.isArray(row) &&
        Object.keys(row).every(key => { return keys.includes(key); }));
}

function unique(values) { return new Set(values).size === values.length; }

function checkMember(row, protocol, existing) {
    fields(row, existing ? ['name', 'peer', 'id'] : ['name', 'peer']);
    requireState(!existing || id(row.id));
    requireState(typeof row.name === 'string' && /^[a-z0-9][a-z0-9.-]{0,62}$/u.test(row.name));
    const url = new URL(row.peer);
    requireState(url.protocol === protocol && url.port && url.origin === row.peer);
}

export function validate(plan, protocol = 'https:') {
    fields(plan, ['cluster', 'voters', 'add', 'remove', 'snapshot']);
    const { cluster, voters, add, remove, snapshot } = plan;
    requireState(id(cluster) && Array.isArray(voters) && voters.length > 0 && (add || remove));
    requireState(typeof snapshot === 'string' && /^[a-f0-9]{64}$/u.test(snapshot));
    voters.forEach(row => { checkMember(row, protocol, true); });
    const ids = voters.map(row => { return row.id; });
    requireState(unique(ids) && (remove === undefined || ids.includes(remove)));
    if (add !== undefined) { checkMember(add, protocol, false); }
    const all = add ? voters.concat(add) : voters;
    requireState(unique(all.map(row => { return row.name; })) && unique(all.map(row => { return row.peer; })));
    requireState(!remove || all.length > 3, 'Cannot shrink below three voters');
}

function roster({ voters, add, remove, cluster }, { members, header }) {
    requireState(header.cluster_id === cluster, 'Wrong control cluster');
    const ids = members.map(row => { return row.ID; });
    requireState(ids.every(id) && unique(ids), 'Invalid control IDs');
    const fresh = add && members.find(row => { return row.peerURLs?.[0] === add.peer; });
    const retiring = members.find(row => { return row.ID === remove; });
    const removed = Boolean(remove && !retiring);
    if (fresh) {
        requireState(fresh.peerURLs.length === 1 && !voters.some(row => { return row.id === fresh.ID; }) &&
            (fresh.name === add.name || (fresh.isLearner && !fresh.name)), 'Unexpected joining member');
    }
    requireState(!removed || !add || (fresh && !fresh.isLearner), 'Premature removal');
    requireState(members.length === voters.length + Number(Boolean(fresh)) - Number(removed), 'Roster drift');
    for (const row of voters) {
        if (row.id !== remove || retiring) {
            const live = members.find(entry => { return entry.ID === row.id; });
            requireState(live?.name === row.name && !live.isLearner &&
                live.peerURLs?.length === 1 && live.peerURLs[0] === row.peer, 'Voter drift');
        }
    }
    return { fresh, retiring };
}

function majority(size) { return Math.floor(size / 2) + 1; }

function progress({ header, members, statuses }) {
    const leader = statuses.find(row => { return row.leader === header.member_id && row.header.member_id === row.leader; });
    const voters = members.filter(row => { return !row.isLearner; });
    const current = new Set();
    if (leader && id(leader.raftTerm) && id(leader.raftIndex)) {
        for (const row of statuses) {
            const member = members.find(entry => { return entry.ID === row.header.member_id; });
            if (member?.name && row.header.cluster_id === header.cluster_id && row.raftTerm === leader.raftTerm &&
                row.leader === leader.leader && !row.errors?.length && Boolean(row.isLearner) === Boolean(member.isLearner) &&
                id(row.raftAppliedIndex) && BigInt(row.raftAppliedIndex) + 32n >= BigInt(leader.raftIndex)) {
                current.add(member.ID);
            }
        }
    }
    const healthy = voters.filter(row => { return current.has(row.ID); }).map(row => { return row.ID; });
    return { healthy, current, voters: voters.length, leader: header.member_id };
}

function next({ plan, view, info, current, fresh, retiring, healthy, voters, leader, kept }) {
    if (fresh?.isLearner) {
        const initialCluster = view.members.map(row => {
            return `${row.name || plan.add.name}=${row.peerURLs[0]}`;
        }).join(',');
        if (!current.has(fresh.ID) || healthy.length + 1 < majority(voters + 1)) {
            return { ...info, action: 'Wait', reason: 'Learner joining or catching up', initialCluster };
        }
        return { ...info, action: 'Promote' };
    }
    if (!retiring) { return { ...info, action: 'Ready' }; }
    if (kept.length < majority(voters - 1)) { return { ...info, action: 'Wait', reason: 'Unsafe new quorum' }; }
    if (leader === plan.remove) { return { ...info, action: 'Transfer', target: kept[0] }; }
    return { ...info, action: 'Remove' };
}

export function decide(plan, view) {
    const { fresh, retiring } = roster(plan, view);
    const { healthy, current, voters, leader } = progress(view);
    const kept = healthy.filter(value => { return value !== plan.remove; });
    const info = { leader, healthy, voters, quorum: majority(voters), joined: fresh?.ID };
    if (!healthy.includes(leader) || healthy.length < majority(voters) ||
        kept.length !== voters - Number(Boolean(retiring))) {
        return { ...info, action: 'Wait', reason: 'Leader, quorum or surviving voter unavailable' };
    }
    if (plan.add && !fresh) { return { ...info, action: 'Add' }; }
    return next({ plan, view, info, current, fresh, retiring, healthy, voters, leader, kept });
}
