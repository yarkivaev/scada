import compileControlCatalog, { matchesDeviceInput, scopeControlSecrets } from '../../application/deploy/compileControlCatalog.js';
import controlReaderSpec from '../../application/deploy/controlReaderSpecs.js';
import expand from '../../application/deploy/expand.js';
import projectControlPlane from '../../application/deploy/projectControlPlane.js';
import { profileDefinitionFor } from '../../application/deploy/releaseNodes.js';
import { brokerSinkOptions } from './brokerTopology.js';
import deploymentTemplate from './deploymentTemplate.js';
import { reconciliationBundle } from './highAvailability/reconciliationBundle.js';

function serverFor(document, name) {
    return document.servers.find(({ id }) => { return id === name; });
}

function historyBindings(expanded, server, policy) {
    const app = profileDefinitionFor(expanded, server).apps.scada;
    const contracts = app.applicationContracts.filter(({ family }) => { return family === policy.historyFamily; });
    const device = server.id.slice(policy.historyDeviceOffset);
    return contracts.flatMap(({ publisherContracts, key }) => {
        return publisherContracts ? publisherContracts.map((id) => {
            if (!Object.hasOwn(policy.historyPublishers, id)) { throw new TypeError(`Unknown history publisher contract ${id}`); }
            return deploymentTemplate(policy.historyPublishers[id], { device, machine: device.replace('-', '') });
        }) : [key];
    });
}

function combinedHistoryBindings(owner, document, policy, routes) {
    const { historyOwnerPrefix, historySource, historyPeer } = policy;
    if (!owner.startsWith(historyOwnerPrefix)) { return []; }
    const expanded = expand(document);
    const server = serverFor(expanded, owner);
    const sensor = serverFor(expanded, historySource);
    const names = new Set(server.fan_in.filter(({ from }) => { return from === sensor.id; }).map(({ name }) => { return name; }));
    const remote = routes(sensor).filter(({ name, peer }) => { return names.has(name) && peer === historyPeer; });
    return [...new Set([...historyBindings(expanded, server, policy), ...remote.flatMap(({ keys }) => { return keys; })])];
}

function readerOptions(spec, owner, config, document, { policy, ports }) {
    return controlReaderSpec(spec, owner, config, {
        delivery(task) { return task.adapter === policy.singleReader ? 'durable' : 'spooled'; },
        pinCredentials(task) { return task.adapter === policy.serialAdapter || Boolean(task.config?.devices); },
        readerExchanges: policy.readerExchanges,
        sinkOptions(exchange) {
            const expanded = expand(document);
            const server = serverFor(expanded, owner);
            const profile = profileDefinitionFor(expanded, server);
            return brokerSinkOptions(ports.readerBroker({ ...expanded, edgeControlPlane: config }, server, profile), exchange);
        },
        historyAdapter: policy.historyAdapter,
        historyNodes(node) { return node.startsWith(policy.historyOwnerPrefix); },
        historyExchange: policy.historyExchange,
        historyBindings(node) { return combinedHistoryBindings(node, document, policy, ports.routes); },
        keyPrefix(node) { return deploymentTemplate(policy.historyKeyPrefix, { device: node.slice(policy.historyDeviceOffset) }); }
    });
}

function catalogPorts(policy, ports) {
    return {
        readers: ports.readers,
        assignments(document, server, profile, readers) {
            return server.id.startsWith(policy.historyOwnerPrefix) ? ports.localAssignments(document, server, profile.apps.scada) : readers;
        },
        pinned(spec) { return spec.adapter === policy.serialAdapter || spec.config?.devices?.includes('rtu:'); },
        oneCopy(spec) { return spec.adapter === policy.singleReader; },
        matchesInput(document, task, { from, name }, node) {
            if (matchesDeviceInput(task.spec, from)) { return true; }
            if (task.spec.adapter === policy.singleReader && from.startsWith(policy.hostMatchingScheme) && new URL(from).hostname === task.spec.source.host) { return true; }
            return ports.readers(document, node.id, name).some(({ taskId }) => { return taskId === task.taskId; });
        },
        localSpec(spec, node) {
            return scopeControlSecrets({ ...spec, ...(policy.localFirstWins.includes(spec.adapter) && { firstWins: true }) }, node);
        },
        readerSpec(spec, owner, config, document) { return readerOptions(spec, owner, config, document, { policy, ports }); },
        placement: ports.placement
    };
}

function checkpoint(config, node, policy) {
    if (node.id !== policy.historyCheckpointNode || config.classifyApply !== true) { return {}; }
    const { historyTokenSecret: name, historyTokenKey: key } = config;
    if (![name, key].every((value) => { return typeof value === 'string' && value.length > 0; })) {
        throw new TypeError('Collector checkpoint credential requires a Secret name and key');
    }
    return { [policy.historyCheckpointKey]: { valueFrom: { secretKeyRef: { name, key } } } };
}

function associatedTasks(classification, catalog) {
    const tasks = classification.tasks.map((task) => {
        const machine = task.spec.machine.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        const marker = new RegExp(`(?:/|"|')${machine}(?:/|"|')`, 'u');
        const near = catalog.tasks.filter(({ spec }) => { return marker.test(JSON.stringify(spec)); }).map(({ taskId }) => { return taskId; });
        return near.length ? { ...task, near } : task;
    });
    return { ...classification, tasks };
}

/** Bind reader, broker and supervisor ports to a declaratively configured control-plane release. */
export default function configuredControlPlane(policy, ports) {
    function historyOwner(node) { return node.startsWith(policy.historyOwnerPrefix); }
    const readers = catalogPorts(policy, ports);
    return function plan(cluster, document = null) {
        const source = document || ports.read();
        return projectControlPlane(cluster, source, policy, {
            catalog(input, config) {
                return (ports.catalog ?? compileControlCatalog)(input, config, readers);
            },
            classification(input, config, catalog) { return associatedTasks(ports.classification(input, config), catalog); },
            replicas(config, input) {
                const central = serverFor(input, policy.central);
                const bus = central.api.find(({ id }) => { return id === policy.brokerApi; });
                return ports.replicas(config.nodes, bus.url, config.writerEpoch);
            },
            supervisor: ports.supervisor,
            historyBindings(node) { return historyOwner(node) ? ports.historyKeys() : []; },
            historyMaintenance: historyOwner,
            checkpoint(config, node) { return checkpoint(config, node, policy); },
            reconcile(apply) { return reconciliationBundle(ports.classifierRules, { apply, catalogSecret: policy.catalogSecret }); }
        });
    };
}
