import deploymentTemplate, { deploymentCondition } from '../../infrastructure/deploy/deploymentTemplate.js';
import expand from './expand.js';
import compileCollectorTasks from './compileCollectorTasks.js';
import { deploymentContext } from './deploymentPlan.js';
import releases from './releases.js';
import collectorProcesses from './collectorProcesses.js';
import { profileDefinitionFor } from './releaseNodes.js';

function sourceScheme(from) {
    const text = String(from);
    const mark = text.indexOf('://');
    return mark < 0 ? '' : text.slice(0, mark);
}

function sourceRule(from, name, rules) {
    const scheme = sourceScheme(from);
    return rules.find((rule) => {
        return (rule.scheme === undefined || rule.scheme === scheme)
            && (rule.suffix === undefined || String(name).endsWith(rule.suffix))
            && (rule.leaf === undefined || String(name).split('/').at(-1) === rule.leaf);
    });
}

function invocation(policy, args, bindings, dsl = policy.dsl) {
    return deploymentTemplate([...policy.cli, '--dsl', dsl, ...args], bindings);
}

/** Build a declared protocol's publisher invocation. */
export function collectorPublisherCommand(adapter, policy) {
    return invocation(policy, policy.publishers[adapter], {});
}

/** Build a collector CLI invocation by matching the first declared source rule. */
export function collectorCommand(from, name, policy) {
    const scheme = sourceScheme(from);
    if (!scheme) { throw new Error(`plant collector address ${from} has no scheme`); }
    const selected = sourceRule(from, name, policy.commands);
    if (!selected) { throw new Error(`plant collector has no command for ${scheme} at ${name}`); }
    return selected.publisher ? collectorPublisherCommand(selected.publisher, policy) : invocation(policy, selected.args, { name }, selected.dsl);
}

/** Parse the serial address used by RTU-backed collector sources. */
export function parseSerialSource(from) {
    const match = /^rtu:\/\/(?<path>\/dev\/tty[A-Za-z0-9]+):(?<baud>\d+):(?<line>[78][NEO][12])(?::(?<slave>\d+))?(?:\?(?<query>.*))?$/u.exec(from);
    if (!match) { throw new Error(`invalid sensors serial address: ${from}`); }
    return { ...match.groups, query: new URLSearchParams(match.groups.query || '') };
}

/** Group source rows by the declared descriptor and project the chosen protocol settings. */
export function collectorSourceProcesses(rows, { descriptions, describe, project, cli }) {
    const adapters = new Map();
    const processes = collectorProcesses(rows, (row) => {
        const { adapter, bindings } = describe(row);
        const spec = deploymentTemplate(descriptions[adapter], bindings);
        adapters.set(spec.name, adapter);
        return { ...spec, command: collectorPublisherCommand(adapter, cli), adapter };
    }, (descriptor, sources) => { return project(descriptor.adapter, sources); });
    return processes.map((process) => { return { ...process, adapter: adapters.get(process.name) }; });
}

function accepts(row, { adapter, stream }, rules) {
    if (stream && row.name !== stream) { return false; }
    if (!adapter) { return true; }
    const rule = sourceRule(row.from, row.name, rules);
    if (!rule) { throw new TypeError(`Unsupported device source ${row.from}`); }
    return rule.adapter === adapter;
}

/** Compile only owned device fan-in rows, with deployment-specific protocol projection. */
export function collectorDeviceAssignments(document, selection, { rules, sourceTypes, collect, compile }) {
    const { cluster, generation = 1 } = selection;
    const expanded = expand(document);
    const servers = expanded.servers.filter((server) => { return !cluster || server.id === cluster; });
    if (cluster && !servers.length) { throw new TypeError(`Unknown collector cluster ${cluster}`); }
    return servers.flatMap((server) => {
        const profile = profileDefinitionFor(expanded, server);
        const rows = (releases(document, server.id).scada.machines || []).filter((row) => { return accepts(row, selection, rules); });
        const processes = sourceTypes.flatMap(({ schemes, projection }) => {
            return collect[projection](rows.filter((row) => { return schemes.includes(sourceScheme(row.from)); }),
                profile.apps.scada, document.sources);
        });
        return compile(processes, generation);
    });
}

/** Render declared consumer assignments in order using the deployment's typed bindings. */
export function collectorConsumerTasks(declarations, cluster, bindings, generation = 1) {
    return declarations.filter(({ when }) => { return !when || deploymentCondition(when, bindings); }).map(({ id, spec }) => {
        return { taskId: `${cluster}/${id}`, specVersion: 1, generation, spec: { ...deploymentTemplate(spec, bindings), delivery: 'durable' } };
    });
}

/**
 * Use the same assignment compiler from rollout, control catalog and collector CLI.
 * Device projections provide typed specs and stable logical identities.
 */
export function configuredCollectorAssignments(policy, collect, validateBindings) {
    const settings = {
        rules: policy.adapters, sourceTypes: policy.sourceTypes ?? [], collect,
        compile(processes, generation) { return compileCollectorTasks(processes, {}, generation); }
    };
    const pattern = new RegExp(policy.site.pattern, 'u');

    function devices(document, selection = {}) {
        return collectorDeviceAssignments(document, selection, settings);
    }

    function site(document, server, app, generation = 1) {
        const cluster = server.id;
        const match = pattern.exec(cluster);
        if (!match) { throw new TypeError(`Unknown collector site ${cluster}`); }
        const bindings = deploymentTemplate(policy.site.bindings, { cluster, app, ...match.groups });
        validateBindings?.(bindings);
        const consumers = collectorConsumerTasks(policy.consumers, cluster, bindings, generation);
        const readers = settings.sourceTypes.length ? devices(document, { cluster, generation }) : [];
        return [...readers, ...consumers];
    }

    function manifest(document, selection) {
        const { cluster, stream, adapter, generation } = selection;
        if (!pattern.test(cluster ?? '') || stream || adapter) { return devices(document, selection); }
        if (document.edgeControlPlane?.enabled) {
            throw new TypeError('Control-mode assignments are managed through the declarative control catalog');
        }
        const { server, profile } = deploymentContext(document, cluster);
        return site(document, server, profile.apps.scada, generation);
    }

    return { devices, site, manifest };
}

/** Project release mappings with an injected fieldbus point decoder. */
export function mapCollectorRelease(values, decode) {
    const machines = (values.machines || []).map((machine) => {
        if (!machine.mapping) { return machine; }
        const decoded = decode([machine.mapping], [machine.from]);
        return { ...machine, mapping: decoded === null ? machine.mapping : decoded[0] };
    });
    return { ...values, machines };
}
