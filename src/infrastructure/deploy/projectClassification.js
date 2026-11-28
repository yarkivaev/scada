import { brokerShovel, brokerUri } from './brokerTopology.js';

function task({ machine, home, eligibleNodes, placement }, { adapter, queuePrefix }) {
    return { taskId: `classify/${machine}`, specVersion: 1, copies: 1, cost: 1, eligibleNodes,
        spec: { adapter, delivery: 'durable', machine, home, queue: queuePrefix + machine }, ...placement };
}

function place(taskValue, holders) {
    const { spec, eligibleNodes, copies } = taskValue;
    const owner = holders[taskValue.taskId] ?? spec.home;
    if (copies !== 1 || !eligibleNodes.includes(owner)) { throw new TypeError(`Supervisor ${owner} cannot classify ${spec.machine}`); }
    return { ...taskValue, owner };
}

function endpoint(uri, central, identity) {
    const { host, username } = new URL(uri);
    if (host === new URL(central).host) { throw new TypeError(`Classification shovel must stay off the central broker ${host}`); }
    return username ? uri : brokerUri(uri, identity);
}

function shovels(tasks, { brokers, central, identity, reconnectDelay }) {
    return tasks.filter(({ spec, owner }) => { return spec.home !== owner; }).map(({ spec, owner }) => {
        const source = brokers[spec.home];
        const destination = brokers[owner];
        if (!source || !destination) { throw new TypeError(`Missing broker for ${spec.machine}`); }
        return brokerShovel({
            name: `classify-${spec.machine}-to-${owner}`, queue: spec.queue, destinationQueue: spec.queue,
            sourceUri: endpoint(source, central, identity), destinationUri: endpoint(destination, central, identity), reconnectDelay
        });
    });
}

/** Project classification ownership, machine lists and direct peer-broker shovels. */
export default function projectClassification(declarations, options) {
    const tasks = declarations.map((declaration) => { return place(task(declaration, options), options.holders ?? {}); });
    const machines = {};
    for (const { owner, spec } of tasks) {
        if (!Object.hasOwn(machines, owner)) { Object.defineProperty(machines, owner, { value: [], enumerable: true }); }
        machines[owner].push(spec.machine);
    }
    return { tasks, shovels: shovels(tasks, options), machines };
}
