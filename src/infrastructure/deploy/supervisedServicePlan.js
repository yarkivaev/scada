import clickhouseTelemetryPolicy from './clickhouseTelemetryPolicy.js';
import { databaseValues } from './databaseSecurity.js';
import deploymentTemplate from './deploymentTemplate.js';
import { brokerPolicy } from './securityPolicy.js';

function aliases(rows, policy, bindings) {
    return Object.fromEntries(rows.map((row) => {
        const variable = { ...bindings, row };
        const metrics = deploymentTemplate(policy.metrics, variable);
        const routes = [...new Set(metrics)].map((metric) => {
            return deploymentTemplate(policy.alias, { ...variable, metric });
        });
        return [row.id, routes];
    }));
}

function configuration(rows, policy, context) {
    return deploymentTemplate(policy.config, { ...context, aliases: aliases(rows, policy, context),
        machines: rows.map((row) => { return deploymentTemplate(policy.machine, { ...context, row }); }) });
}

function jsonWithReferences(config, declarations = {}) {
    const text = JSON.stringify(config);
    return Object.entries(declarations).reduce((value, [key, reference]) => {
        return value.replace(JSON.stringify(key), () => { return reference; });
    }, text);
}

function processImages(settings, history) {
    return history.enabled ? history.images : { site: settings.image, telemetry: settings.telemetry?.image, supervisor: settings.supervisorImage };
}

function serviceValues(base, settings, history, { images, security, policy }) {
    const repair = settings.repairHistoryOnStart;
    if (typeof repair !== 'boolean') { throw new TypeError(policy.repairPolicyError); }
    const context = { settings, history, images, repair };
    const scada = { ...base, ...deploymentTemplate(policy.site, { ...context,
        machines: settings.machines.map((row) => { return deploymentTemplate(policy.siteMachine, { row }); }),
        machineIds: settings.machines.map(({ id }) => { return id; }) }) };
    const telemetry = settings.telemetry ? clickhouseTelemetryPolicy({ ...settings.telemetry, image: images.telemetry,
        ...(history.enabled && { retentionDays: history.retentionDays, coordinatedRetention: true }) }, policy.telemetrySubject) : undefined;
    if (telemetry) { scada.env.push(...deploymentTemplate(policy.telemetryEnvironment, { telemetry })); }
    if (history.enabled) { scada.env.push(...deploymentTemplate(policy.historyEnvironment, { history })); }
    scada.postgres = databaseValues(scada.postgres, security);
    if (security?.database) {
        scada.env = scada.env.filter(({ name }) => { return !policy.databaseEnvironment.includes(name); });
    }
    return { scada, telemetry };
}

function supervisor(base, settings, history, security, policy) {
    const broker = brokerPolicy(security);
    const authenticated = broker && broker.phase !== 'prepare';
    const dialect = history.enabled ? policy.historyDialect : policy.defaultDialect;
    const config = configuration(settings.machines, { ...policy.supervisor, alias: policy.supervisor.aliases[dialect] },
        { host: deploymentTemplate(policy.host, base), history });
    const selected = history.enabled ? { history: deploymentTemplate(policy.historyConfiguration, { history }), ...config } : config;
    if (authenticated) { selected.rabbitmq.credentials = policy.credentialVariables; }
    return { config: jsonWithReferences(selected, authenticated ? policy.credentials : undefined), broker, authenticated };
}

/** Compiles local service and supervisor values from templates and a validated history policy. */
export function supervisedServicePlan(base, settings, security, policy, ports) {
    if (!settings?.machines?.length) { throw new Error(policy.machinesError); }
    const history = { ...ports.history(settings.localHistory), legacyQueues: [] };
    if (history.enabled && !settings.telemetry) { throw new Error(policy.historyTelemetryError); }
    const images = processImages(settings, history);
    const rendered = supervisor(base, settings, history, security, policy);
    const { scada, telemetry } = serviceValues(base, settings, history, { images, security, policy });
    const collector = { ...base.processes[0] };
    const control = { ...settings, localHistory: history, supervisorImage: images.supervisor, ...(telemetry && { telemetry }),
        config: rendered.config, collector, enabled: true, lease: history.enabled, leaseName: policy.leaseName,
        ...(rendered.authenticated && { brokerSecret: rendered.broker.runtimeSecret }) };
    return { ...base, ...(history.enabled && { rabbitmq: { ...base.rabbitmq, definitions: ports.broker(base.rabbitmq.definitions, control) } }),
        processes: [collector], collector, scada, [policy.valuesKey]: control };
}

/** Projects one standby supervisor using the same machine and alias contracts as its primary. */
export function standbySupervisor(settings, bindings, policy) {
    const config = configuration(settings.machines, policy.supervisor, bindings);
    return deploymentTemplate(policy.values, { settings, ...bindings, config: jsonWithReferences(config, policy.credentials) });
}
