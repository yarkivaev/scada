import { collectorDeployment, deploymentContext, retiredDeployments } from '../../application/deploy/deploymentPlan.js';
import { brokerClientEnvironment } from './brokerSecurity.js';
import deploymentTemplate from './deploymentTemplate.js';
import { brokerPolicy } from './securityPolicy.js';

function collectorApp(profile, server, policy) {
    const app = profile.apps.scada;
    const companion = profile[policy.companion];
    const image = server.profile.variables?.[policy.imageVariable];
    return { ...app, ...(companion && { [policy.companion]: companion }),
        ...(image && { collector: { ...app.collector, image } }) };
}

function compileCollectors(context, policy, ports) {
    const { app, target, scada } = context;
    const machines = scada.machines.filter(({ from }) => {
        return !policy.excludedSources.some((prefix) => { return from.startsWith(prefix); });
    });
    const sources = ports.processes(machines, app, context);
    const initial = sources[0];
    const defaults = initial ? deploymentTemplate(policy.environment, target) : {};
    const environment = Object.fromEntries(Object.entries(defaults).map(([key, value]) => {
        return [key, Object.hasOwn(initial.env, key) ? initial.env[key] : value];
    }));
    const assignments = ports.assignments(context);
    const { collector } = app;
    const processes = collectorDeployment(sources, { image: collector?.image, resources: collector?.resources,
        command: policy.command, hostSecurity: policy.hostSecurity, environment, assignments }).map((process) => {
        return ports.control(process, context);
    });
    return { sources, processes };
}

function secureValues(rabbitmq, processes, broker, ports) {
    if (!broker) { return rabbitmq; }
    const secured = ports.brokerValues(rabbitmq, broker);
    if (broker.phase !== 'prepare') {
        const { AMQP_URL: amqp, MQTT_URL: mqtt } = brokerClientEnvironment(broker);
        processes.forEach(({ env }) => { Object.assign(env, { AMQP_URL: amqp, MQTT_URL: mqtt }); });
    }
    return secured;
}

function chartPlan(context, policy, ports) {
    const { app, cluster, scada, target, server, broker } = context;
    const { namespace, ...settings } = target;
    const { sources, processes } = compileCollectors(context, policy, ports);
    const rabbitmq = secureValues({ ...scada.rabbitmq, extraConfig: { ...scada.rabbitmq.extraConfig, cluster_name: cluster },
        definitions: ports.broker(context) }, processes, broker, ports);
    const { values, extra } = ports.project({ ...context, values: { ...scada, ...settings, processes, rabbitmq } });
    const adapters = sources.length ? ['collector', ...sources.map(({ adapter }) => { return adapter; })] : [];
    const groups = adapters.map((adapter) => { return app[adapter]?.replaces || []; });
    const nodeAddress = new URL(server.api.find(({ id }) => { return id === policy.address; }).url).hostname;
    return { context: cluster, namespace, nodeAddress, release: cluster, chart: policy.chart, values,
        retirements: retiredDeployments({ prefix: settings.prefix, groups, desired: processes, extra }) };
}

/** Compile collector and transport requirements for a chart with caller-supplied source and application ports. */
export default function collectorChartPlan(cluster, document, security, policy, ports) {
    if (!policy.targets.includes(cluster)) { throw new Error(policy.targetError); }
    const broker = brokerPolicy(security);
    const plant = document || ports.read();
    const context = deploymentContext(plant, cluster);
    const { target, profile, server } = context;
    if (target.namespace !== policy.namespace || target.prefix !== policy.prefix) { throw new Error(policy.scopeError); }
    const app = collectorApp(profile, server, policy);
    return chartPlan({ ...context, app, broker, plant, cluster, security }, policy, ports);
}
