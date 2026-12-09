import { bindingKey, identity } from './queueActionPlan.js';

function sameScope(left, right) {
    return left.node === right.node && left.vhost === right.vhost;
}

function inspectedQueue(row, bindings, references, referencesComplete, verify) {
    const { name: queue, ready, unacked, bytes, consumers } = row;
    const referencedBy = references.filter((reference) => { return reference.queue === queue; });
    const countsKnown = [ready, unacked, consumers].every((count) => { return Number.isSafeInteger(count) && count >= 0; });
    let recommendation = 'review-retirement';
    if (verify || !countsKnown || !referencesComplete || referencedBy.length) {
        recommendation = 'verify-route';
    } else if (consumers > 0 || unacked > 0) {
        recommendation = 'verify-consumer';
    }
    let remainder = 'preserve';
    if (recommendation === 'review-retirement') {
        remainder = ready > 0 ? 'preserve-and-verify' : 'empty';
    }
    return { queue, ready, unacked, bytes, consumers, bindings: bindings.map(identity), referencedBy, recommendation, remainder };
}

function compareBindings(expected, observed, queues) {
    const bindings = expected.flatMap(({ queue, bindings: rows = [] }) => {
        return rows.map((row) => { return { ...row, queue }; });
    });
    const expectedKeys = new Set(bindings.map(bindingKey));
    const observedKeys = new Set(observed.map(bindingKey));
    return {
        missingBindings: bindings.filter((binding) => { return !observedKeys.has(bindingKey(binding)); }),
        unexpectedBindings: observed.filter((row) => {
            return queues.has(row.queue) && !expectedKeys.has(bindingKey(row));
        }).map(identity)
    };
}

export default function queueTopologyAudit(scopes, contracts) {
    const coverage = scopes.map(({ queuePatterns, verifyQueues = [], inventoryAll = false, ...scope }) => {
        return { scope, inventoryAll, verifyQueues: new Set(verifyQueues), patterns: queuePatterns.map((pattern) => { return new RegExp(pattern, 'u'); }) };
    });
    return (snapshots, now, maxAgeMs = 90000) => {
        function fresh(snapshot) {
            return snapshot?.complete && snapshot.at <= now && now - snapshot.at <= maxAgeMs;
        }
        const observedReferencesComplete = snapshots.every((snapshot) => {
            return fresh(snapshot) && Array.isArray(snapshot.queueReferences) && snapshot.queueReferencesComplete !== false;
        });
        const references = snapshots.flatMap(({ queueReferences = [], node, vhost }) => {
            return queueReferences.map((reference) => { return { ...reference, observedAt: { node, vhost } }; });
        });
        return coverage.map(({ scope, inventoryAll, patterns, verifyQueues }) => {
            const snapshot = snapshots.find((row) => { return sameScope(scope, row); });
            const referencesComplete = scope.referenceCoverage !== 'local' && observedReferencesComplete;
            const report = { ...scope, complete: Boolean(fresh(snapshot)), referencesComplete, missingQueues: [], missingBindings: [],
                unexpectedBindings: [], undeclaredQueues: [], ...(inventoryAll && { matchesDeclaredTopology: null }) };
            if (!report.complete) { return report; }
            const expected = contracts.filter((contract) => { return sameScope(scope, contract); });
            const names = new Set(expected.map(({ queue }) => { return queue; }));
            const observed = new Set(snapshot.queues.map(({ name }) => { return name; }));
            report.missingQueues = [...names].filter((name) => { return !observed.has(name); });
            Object.assign(report, compareBindings(expected, snapshot.bindings, names));
            report.undeclaredQueues = snapshot.queues.filter(({ name }) => {
                return !names.has(name) && (inventoryAll || patterns.some((pattern) => { return pattern.test(name); }));
            }).map((row) => {
                const routes = references.filter(({ vhost }) => { return vhost === undefined || vhost === scope.vhost; });
                return inspectedQueue(row, snapshot.bindings.filter(({ queue }) => { return queue === row.name; }), routes,
                    referencesComplete, verifyQueues.has(row.name) || !patterns.some((pattern) => { return pattern.test(row.name); }));
            });
            if (inventoryAll) {
                report.matchesDeclaredTopology = [report.missingQueues, report.missingBindings, report.unexpectedBindings,
                    report.undeclaredQueues].every((rows) => { return rows.length === 0; });
            }
            return report;
        });
    };
}
