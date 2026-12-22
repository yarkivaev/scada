/** Bind trusted monitoring sources and exclusive route queues at gateway startup. */
import { z } from 'zod';
import networkLoad from '../../application/management/networkLoad.js';
import controlLoad from './controlLoad.js';
import historyLagLoad from './historyLagLoad.js';
import { contextName } from './protocol.js';
import prometheusLoad from './prometheusLoad.js';
import rabbitmqLoad from './rabbitmqLoad.js';
import telemetryLoad from './telemetryLoad.js';

const credential = z.string().regex(/^[A-Z_][A-Z0-9_]*$/u);
const queueName = z.string().min(1).max(300);
const kubeName = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/u);
const kubeTunnel = z.strictObject({
    context: contextName, namespace: kubeName, pod: kubeName, port: z.int().min(1).max(65535)
});
const kubeService = z.strictObject({ context: contextName, namespace: kubeName, service: kubeName, port: kubeName });
const historyDatabase = z.strictObject({
    kubernetes: kubeTunnel, database: z.string().min(1).max(128),
    username: z.string().min(1).max(128), passwordEnv: credential
});
const historyStore = z.union([historyDatabase, z.strictObject({ kubernetes: kubeService })]);
const history = z.strictObject({
    site: contextName, primary: historyStore, standby: historyStore,
    machines: z.array(contextName).min(1).max(30)
});
const telemetry = z.strictObject({
    site: contextName,
    kubernetes: kubeService,
    sensors: z.record(contextName, z.array(z.string().min(1).max(200)).min(1).max(30))
}).refine(({ sensors }) => {
    return Object.keys(sensors).length > 0 && Object.keys(sensors).length <= 25;
});
const rabbitmq = z.strictObject({
    site: contextName, url: z.string().min(1).optional(), kubernetes: kubeTunnel.optional(),
    vhost: z.string().min(1).default('/'),
    prefix: z.string().max(150).optional(), username: z.string().min(1).optional(), passwordEnv: credential.optional()
}).refine(({ username, passwordEnv, url, kubernetes }) => {
    return Boolean(username) === Boolean(passwordEnv) && Boolean(url) !== Boolean(kubernetes);
});
const metric = z.strictObject({
    name: contextName, query: z.string().min(1).max(5000), unit: z.string().max(40),
    resourceLabel: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/u).optional()
});
const prometheusFields = { site: contextName, metrics: z.array(metric).min(1).max(30) };
const prometheus = z.union([
    z.strictObject({ ...prometheusFields, url: z.string().min(1), tokenEnv: credential.optional(),
        internalService: z.boolean().optional() }),
    z.strictObject({ ...prometheusFields, kubernetes: kubeService })
]);
const control = z.union([z.strictObject({
    site: contextName, envPrefix: credential.default('CONTROL'),
    quorum: z.boolean().optional(),
    keyPrefix: z.string().min(1).max(200).optional()
}), z.strictObject({ site: contextName, kubernetes: kubeService })]);
const link = z.strictObject({
    from: contextName, to: contextName, broker: contextName, queue: queueName, stream: queueName.optional()
});
export const observationConfig = z.strictObject({
    rabbitmq: z.record(contextName, rabbitmq).default({}),
    prometheus: z.record(contextName, prometheus).default({}),
    telemetry: z.record(contextName, telemetry).default({}),
    history: z.record(contextName, history).default({}),
    control: z.record(contextName, control).default({}),
    links: z.array(link).default([])
}).default({ rabbitmq: {}, prometheus: {}, telemetry: {}, history: {}, control: {}, links: [] });

function validateLinks(links, brokers, topology) {
    const sites = new Set(topology?.sites.map(({ name }) => { return name; }));
    const seen = new Set();
    links.forEach(({ from, to, broker, queue, stream }) => {
        if (!sites.has(from) || !sites.has(to) || brokers.get(broker)?.site !== from || from === to) {
            throw new Error(`invalid route observation ${from} -> ${to}`);
        }
        const key = JSON.stringify([broker, queue]);
        if (seen.has(key)) {
            throw new Error(`route observation queue ${queue} is already bound`);
        }
        if (stream && !topology.flows.some((flow) => {
            return flow.from === from && flow.to === to && flow.streams.includes(stream);
        })) {
            throw new Error(`unknown stream ${stream} on route ${from} -> ${to}`);
        }
        seen.add(key);
    });
}

function shared(source) {
    let pending;
    function sample() {
        pending ??= source.sample().finally(() => { pending = undefined; });
        return pending;
    }
    return { ...source, sample };
}

export default function readObservations(config, topology, env) {
    const brokers = new Map(Object.entries(config.rabbitmq).map(([name, source]) => {
        return [name, shared(rabbitmqLoad(source, env))];
    }));
    validateLinks(config.links, brokers, topology);
    const metrics = new Map(Object.entries(config.prometheus).map(([name, source]) => {
        return [name, shared(prometheusLoad(source, env))];
    }));
    function telemetrySource(source) { return telemetryLoad(source); }
    for (const [sources, load] of [[config.telemetry, telemetrySource], [config.history, historyLagLoad],
        [config.control, controlLoad]]) {
        Object.entries(sources).forEach(([name, source]) => {
            if (metrics.has(name)) {
                throw new Error(`duplicate metric source ${name}`);
            }
            metrics.set(name, shared(load(source, env)));
        });
    }
    return networkLoad(brokers, metrics, config.links);
}
