import { createHash } from 'node:crypto';
import assessQueueHealth from './queueHealth.js';
import auditTopology from './queueTopologyAudit.js';

function revision(witness, configuration) {
    const entries = Object.entries(witness).sort(([first], [second]) => { return first.localeCompare(second); });
    return createHash('sha256').update(JSON.stringify([configuration, entries])).digest('hex');
}

async function sampleOf(source, at) {
    try { return await source.sample(); } catch {
        return { node: source.node, vhost: source.vhost, at, complete: false, queues: [], bindings: [] };
    }
}

export default function queueMonitor({ node, vhost, contracts, rules, samples, witness, continuity, configuration,
    clock = Date.now, healthOptions = {}, topologyAudit = [] }) {
    const history = [];
    const audit = auditTopology(topologyAudit, contracts);
    let report = { scopes: [], queues: [], continuity: {}, witnessAvailable: false, revision: null };
    function remember(snapshots) {
        history.push(...snapshots);
        const first = history.findIndex(({ at }) => { return at >= clock() - 20 * 60 * 1000; });
        history.splice(0, first < 0 ? history.length : first);
        const limit = 48 * samples.length;
        if (history.length > limit) { history.splice(0, history.length - limit); }
    }
    return {
        health() { return report; },
        async observe({ record = false } = {}) {
            const at = clock();
            const [snapshots, observed, proofs] = await Promise.all([
                Promise.all(samples.map((source) => { return sampleOf(source, at); })),
                witness().catch(() => { return null; }),
                Promise.all(rules.map(async (rule) => { return [rule.id, await continuity(rule).catch(() => { return {}; })]; }))
            ]);
            const byRule = Object.fromEntries(proofs);
            const health = assessQueueHealth({ contracts, observation: snapshots, previous: history, now: clock(), ...healthOptions });
            const witnessAvailable = observed !== null;
            const currentRevision = witnessAvailable ? revision(observed, configuration) : null;
            if (record) { remember(snapshots); }
            const local = snapshots.find((item) => { return item.node === node && item.vhost === vhost; });
            report = { scopes: snapshots.map(({ node: site, vhost: host, at: time, complete }) => {
                return { node: site, vhost: host, at: time, complete };
            }), queues: health, continuity: byRule, witnessAvailable, revision: currentRevision,
                ...(topologyAudit.length && { topologyAudit: audit(snapshots, clock(), healthOptions.maxAgeMs) }) };
            return {
                at, quorum: witnessAvailable, complete: snapshots.length > 0 && snapshots.every(({ complete }) => { return complete; }),
                revision: currentRevision, witness: observed,
                health: health.filter(({ contract }) => { return contract.node === node && contract.vhost === vhost; })
                    .map(({ contract, ...state }) => { return { ...state, queue: contract.queue }; }),
                bindings: local?.bindings ?? [], continuityByRule: byRule
            };
        }
    };
}
