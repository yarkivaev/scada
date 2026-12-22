import deploymentTemplate from './deploymentTemplate.js';

function membersOf(members, learner) {
    return members.filter((item) => { return (item.learner === true) === learner; }).map(({ name }) => { return name; });
}

function grants(prefix, nodeIds, policy) {
    return [...deploymentTemplate(policy.shared ?? [], { prefix }),
        ...nodeIds.map((id) => { return deploymentTemplate(policy.node, { id, prefix }); })];
}

/** Inspect a quorum and compile declared namespaced grants. */
export default function configuredEtcdInventory(policy) {
    const { members, client } = policy;
    return {
        inventory(snapshot) {
            const services = snapshot.services ?? [];
            const live = snapshot.members ?? [];
            return { voters: membersOf(live, false), learners: membersOf(live, true),
                localTraffic: services.length > 0 && services.every(({ externalTrafficPolicy }) => { return externalTrafficPolicy === 'Local'; }),
                clientPort: snapshot.clientPort ?? members.clientPort, peerPort: snapshot.peerPort ?? members.peerPort };
        },
        nextLearner(liveVoters) { return members.voters.find((id) => { return !liveVoters.includes(id); }) ?? null; },
        targetMembers() { return { ...members, voters: [...members.voters], agents: [...members.agents] }; },
        roles(prefix, nodeIds) { return grants(prefix, nodeIds, policy.control); },
        claimRoles(prefix, nodeIds) { return grants(prefix, nodeIds, policy.claims); },
        clientSubject() { return client.subject; },
        clientExtensions() { return client.extensions; }
    };
}
