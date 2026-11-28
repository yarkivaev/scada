import rabbitmqDefinitions from '../messaging/rabbitmq/definitions.js';
import { appendBrokerResources, brokerEndpoint, brokerOutboxes, brokerPeerOutboxes, brokerShovel, brokerStreamBindings, brokerStreams } from './brokerTopology.js';
import deploymentTemplate from './deploymentTemplate.js';

function archiveOutboxes(document, families, policy, reconnectDelay) {
    const { archive, local, access, exchange } = policy;
    return brokerOutboxes(families, { sourceUri: local, destinationUri: brokerEndpoint(document, archive, access),
        reconnectDelay, destination: archive, exchange(family) { return deploymentTemplate(exchange, { family }); } });
}

function publisherKeys(contract, patterns) {
    return contract.publisherContracts ? contract.publisherContracts.map((id) => {
        if (!Object.hasOwn(patterns, id)) { throw new TypeError(`Unknown publisher contract ${id}`); }
        return patterns[id];
    }) : [contract.key];
}

function inboundShovels(document, server, context, policy) {
    const peers = server.fan_in.filter(({ from }) => { return from === policy.peerSource; });
    const sourceUri = brokerEndpoint(document, policy.peerSource, policy.access);
    return policy.inbound.filter(({ suffix }) => {
        return peers.some(({ name }) => { return name.endsWith(`/${suffix}`); });
    }).map((item) => {
        return brokerShovel({ ...deploymentTemplate(item, context), sourceUri, destinationUri: policy.local, reconnectDelay: policy.reconnectDelay });
    });
}

function retargetArchive(document, result, policy) {
    const { archiveRetarget } = policy;
    if (document.edgeControlPlane?.historyEnabled !== true) { return; }
    const shovel = result.parameters.find(({ name }) => { return name === archiveRetarget.shovel; });
    if (shovel) {
        shovel.value['src-queue'] = archiveRetarget.queue;
        appendBrokerResources(result, { queues: [archiveRetarget.queue] });
    }
}

/** Project a subscriber broker with local publishers, incoming shovels and replicated resources. */
export function subscriberBrokerDefinitions(document, server, app, policy, ports) {
    const contracts = app.applicationContracts;
    const families = contracts.map((contract) => { return { family: contract.family, keys: publisherKeys(contract, policy.publishers) }; });
    const exchanges = [...new Set([...families.map(({ family }) => { return deploymentTemplate(policy.exchange, { family }); }), ...policy.base.exchanges])];
    const context = { app, device: server.id.slice(policy.nodePrefix.length), suffix: server.id.replace(policy.shortPrefix, '') };
    const outboxes = archiveOutboxes(document, families, policy, policy.reconnectDelay);
    const result = rabbitmqDefinitions({ ...deploymentTemplate(policy.base, context), exchanges, outboxes });
    result.parameters.push(...inboundShovels(document, server, context, policy));
    result.policies = deploymentTemplate(policy.policies, context);
    retargetArchive(document, result, policy);
    const replicated = ports.replicate(document, server.id, result);
    return appendBrokerResources(replicated, deploymentTemplate(policy.resources, context));
}

function routeQueues(target, host, policy) {
    const pattern = new RegExp(policy.pattern, 'u');
    const rows = host.fan_in.filter(({ name }) => { return pattern.test(name); });
    const fragments = rows.map(({ from, name }) => {
        const machine = name.split('/')[policy.pathIndex];
        const device = deploymentTemplate(from.startsWith(policy.specialSource.prefix) ? policy.specialSource.device : policy.device, { machine });
        return deploymentTemplate(policy.instance, { machine, device });
    });
    return appendBrokerResources(target, {
        queues: [...fragments.flatMap(({ queues }) => { return queues; }), ...policy.extraQueues],
        bindings: [...fragments.flatMap(({ bindings }) => { return bindings; }), ...fragments.map(({ extraBinding }) => { return extraBinding; })]
    });
}

function outboundPeers(document, routes, streams, policy) {
    return document.servers.filter(({ id }) => { return id.startsWith(policy.peerPrefix); }).flatMap(({ id }) => {
        return brokerPeerOutboxes(id, routes, streams.subscriptionsTo(id), (group, peer) => {
            const { queue, exchanges, defaultExchange } = policy.peerOutboxes;
            return { queue: deploymentTemplate(queue, { group, device: peer.slice(policy.peerDeviceOffset) }),
                exchange: exchanges[group] ?? defaultExchange };
        });
    });
}

function publishedExchanges(config, policy) {
    return [...config.centralExchanges, ...policy.extraExchanges].map((family) => {
        return deploymentTemplate(policy.exchange, { family });
    });
}

/** Build a publisher broker and its downstream outboxes from subscriptions. */
export function publisherBrokerDefinitions(document, source, config, policy, ports) {
    const additionalSource = document.edgeControlPlane?.enabled === true && source.id === policy.additionalHost ? policy.additionalSource : undefined;
    const streams = brokerStreams(document, source, { service: policy.access.service, additionalSource });
    const routes = ports.routes(streams.host);
    const archive = streams.subscriptionsTo(policy.archive);
    const keys = brokerStreamBindings(routes, archive);
    const families = config.centralExchanges.map((family) => { return { family, keys: family === policy.archiveFilteredFamily ? keys : ['#'] }; });
    const outboxes = [...archive.size ? archiveOutboxes(document, families, policy, config.reconnectDelay) : [],
        ...outboundPeers(document, routes, streams, policy)];
    const result = rabbitmqDefinitions({ ...policy.base, exchanges: publishedExchanges(config, policy), outboxes });
    const expanded = routeQueues(result, streams.host, policy.routeQueues);
    const module = document.profiles?.[source.profile?.id];
    return ports.replicate(document, source.id, ports.transform(expanded, module));
}
