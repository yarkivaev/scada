/** Render a compact management snapshot and the selected site's detail view. */
import terminalLabel from './terminalLabel.js';
import { contextState } from './topologyStatus.js';

function readyCount(rows) {
    return rows.filter(({ state }) => { return state === 'ready'; }).length;
}

function linesForFlows(flows, limit) {
    const shown = flows.slice(0, limit);
    return [
        ...shown.map(({ from, to, kind, streams, traffic, evidence }) => {
            const rate = evidence?.filter(({ ackRate }) => { return ackRate !== undefined; })
                .map(({ ackRate }) => { return ackRate; });
            const details = [kind, streams === undefined ? undefined : `(${streams})`,
                traffic, rate?.length ? `ack/s ${rate.join(', ')}` : undefined];
            return `  ${from} -> ${to}   ${details.filter(Boolean).join(' ')}`;
        }),
        ...(flows.length > shown.length ? [`  +${flows.length - shown.length} more routes`] : [])
    ];
}

function overviewFlows(flows) {
    const destinations = Map.groupBy(flows, ({ to }) => { return to; });
    return [...destinations.values()].flatMap((routes) => {
        return [...Map.groupBy(routes, ({ kind }) => { return kind; }).values()].map((links) => {
            const [first] = links;
            if (links.length === 1 || !first.kind) { return links; }
            const sources = [...new Set(links.map(({ from }) => { return from; }))];
            const prefix = sources.slice(0, 2).join(', ');
            const from = sources.length > 2 ? `${prefix}, +${sources.length - 2}` : prefix;
            return [{ from, to: first.to, kind: `${first.kind} · ${links.length} routes` }];
        }).flat();
    }).toSorted((a, b) => { return a.to.localeCompare(b.to); });
}

function groupModel(context, declared = {}) {
    const nodes = context.members ?? [context];
    const components = context.components ?? [];
    const roles = new Map(declared.sites?.map(({ name, role }) => { return [name, role]; }));
    const sites = nodes.map(({ name, state, error }) => {
        const local = context.members
            ? components.filter(({ id }) => { return id.startsWith(`${name}/`); })
                .map(({ id, ...component }) => { return { ...component, id: id.slice(name.length + 1) }; })
            : components;
        return { name, state: state ?? contextState(context), error, components: local, role: roles.get(name) };
    });
    return { name: context.name, sites, components, state: context.state ?? contextState(context), flows: declared.flows ?? [] };
}

function models(status, profile, contextName) {
    if (status.topology) {
        const { sites, flows, state } = status.topology;
        return [{ name: contextName ?? 'system', state,
            sites: sites.map((site) => { return { ...site, components: [], observedTopology: true }; }),
            flows: flows.map((flow) => { return { ...flow, streams: flow.streams.length }; }), components: [] }];
    }
    return status.contexts.map((row) => { return groupModel(row, profile?.groups?.[row.name]); });
}

function heading({ name, state, sites, components }) {
    const counts = [`${readyCount(sites)}/${sites.length} sites ready`];
    if (components.length) { counts.push(`${readyCount(components)}/${components.length} components ready`); }
    return [`SCADA / ${name}   ${state.toUpperCase()}`, counts.join('   |   ')];
}

function siteLine(site, selected, columns) {
    const prefix = selected ? '> ' : '  ';
    const { name, role, error, state, components, observedTopology } = site;
    let count = '-';
    if (!error && !observedTopology) { count = `${readyCount(components)}/${components.length}`; }
    if (columns < 68) {
        return `${prefix}${name}  ${role ?? '-'}  ${state}  ${count}`;
    }
    return `${prefix}${name.padEnd(15)}  ${(role ?? '-').padEnd(20)}  ${state.padEnd(9)}  ${count}`;
}

function problems(sites) {
    return sites.flatMap(({ error, name, components }) => {
        if (error) { return [`  ${name}: ${error}`]; }
        return components.filter(({ state }) => { return state !== 'ready'; })
            .map(({ id, state }) => { return `  ${name}/${id}   ${state}`; });
    });
}

function queueLines({ brokers = [] }, sites, detail) {
    const sources = brokers.filter(({ site }) => { return sites.has(site); });
    const queues = sources.flatMap(({ site, queues: rows = [] }) => {
        return rows.map((row) => { return { site, ...row }; });
    }).toSorted((a, b) => { return (b.ready ?? 0) + (b.unacked ?? 0) - (a.ready ?? 0) - (a.unacked ?? 0); });
    const errors = sources.filter(({ error }) => { return error; })
        .map(({ site, name, error }) => { return `  ${site}/${name}: ${error}`; });
    return [...errors, ...queues.slice(0, detail ? 10 : 3).map(({ site, name, ready, unacked, ackRate }) => {
        return `  ${site}/${name}   ready ${ready ?? '?'}   unacked ${unacked ?? '?'}   ack/s ${ackRate ?? '?'}`;
    })];
}

function readyMetricLines({ metrics = [] }, sites, detail) {
    return metrics.filter(({ site }) => { return sites.has(site); }).flatMap(({ site, metrics: rows = [] }) => {
        return rows.filter(({ name, resource, value }) => {
            return name === 'rabbitmq-queue-ready' && resource && Number.isFinite(value) && value >= 0;
        }).map(({ resource, value }) => { return { site, resource, value }; });
    }).toSorted((a, b) => { return b.value - a.value; }).slice(0, detail ? 10 : 3)
        .map(({ site, resource, value }) => { return `  ready ${value}   ${site}/${resource}`; });
}

function metricValue(value, unit) {
    if (unit === 'bytes' && value >= 1048576) { return `${(value / 1048576).toFixed(1)} MiB`; }
    const rounded = new Intl.NumberFormat('en', { maximumFractionDigits: 3 }).format(value);
    return `${rounded} ${unit}`;
}

function siteMetrics(site, rows, detail) {
    if (detail) {
        return rows.map((metric) => {
            const id = [metric.name, metric.resource].filter(Boolean).join('/');
            return `  ${site}/${id}   ${metric.error ?? metricValue(metric.value, metric.unit)}`;
        });
    }
    return [...Map.groupBy(rows, ({ name }) => { return name; })].map(([name, values]) => {
        const valid = values.filter(({ error }) => { return !error; });
        if (valid.length === 0) { return `  ${site}/${name}   ${values[0].error}`; }
        const numbers = valid.map(({ value }) => { return value; });
        const { unit } = valid[0];
        const min = metricValue(Math.min(...numbers), unit);
        const max = metricValue(Math.max(...numbers), unit);
        const range = min === max ? min : `${min} – ${max}`;
        const unavailable = values.length - valid.length;
        return `  ${site}/${name}   ${range}${unavailable ? `   (${unavailable} unavailable)` : ''}`;
    });
}

function metricLines({ metrics = [] }, sites, detail) {
    return metrics.filter(({ site }) => { return sites.has(site); }).flatMap(({ site, name, metrics: rows = [], error }) => {
        return error ? [`  ${site}/${name}: ${error}`] : siteMetrics(site, rows, detail);
    }).slice(0, detail ? 12 : 6);
}

function observations(sites, detail, error, load = {}) {
    if (error) { return ['', 'OBSERVATIONS', `  Unavailable: ${error}`]; }
    const names = new Set(sites.map(({ name }) => { return name; }));
    const nativeQueues = queueLines(load, names, detail);
    const queues = nativeQueues.length ? nativeQueues : readyMetricLines(load, names, detail);
    const metrics = metricLines(load, names, detail);
    return ['', 'OBSERVATIONS', ...(queues.length ? ['  Queues', ...queues] : ['  Queues         not configured']),
        ...(metrics.length ? ['  Metrics', ...metrics] : ['  Metrics        not configured'])];
}

function overview(group, selection, { rows, columns }, measured) {
    const issues = problems(group.sites);
    const header = columns < 68 ? '  SITE  ROLE  STATE  READY' : '  SITE             ROLE                  STATE      COMPONENTS';
    const limit = rows && rows < 30 ? 3 : 6;
    return [...heading(group), '', header,
        ...group.sites.map((site) => { return siteLine(site, site === selection, columns); }),
        ...(issues.length ? ['', 'PROBLEMS', ...issues.slice(0, 5),
            ...(issues.length > 5 ? [`  +${issues.length - 5} more`] : [])] : []),
        ...measured,
        '', group.flows.length ? `TOPOLOGY   ${group.flows.length} routes` : 'TOPOLOGY',
        ...(group.flows.length ? linesForFlows(overviewFlows(group.flows), limit) : ['  No topology configured'])];
}

function siteDetail(group, site, columns, measured) {
    const flows = group.flows.filter(({ from, to }) => { return from === site.name || to === site.name; });
    return [`SCADA / ${group.name} / ${site.name}   DETAILS`, siteLine(site, false, columns),
        ...(site.error ? [`  ${site.error}`] : []),
        ...measured,
        '', 'COMPONENTS', ...site.components.map(({ id, state }) => { return `  ${id}   ${state}`; }),
        '', 'TOPOLOGY', ...(flows.length ? linesForFlows(flows, 12) : ['  No routes configured for this site'])];
}

function fit(line, columns) {
    const text = terminalLabel(line).trimEnd();
    const characters = [...text];
    return characters.length <= columns ? text : `${characters.slice(0, columns - 1).join('')}…`;
}

function viewport(lines, rows) {
    if (!rows || lines.length <= rows) { return lines; }
    const compact = lines.filter(Boolean);
    if (compact.length <= rows) { return compact; }
    if (rows <= 4) { return compact.slice(0, rows); }
    const footer = compact.at(-1);
    const window = Math.max(1, rows - 4);
    const selected = compact.findIndex((line) => { return line.startsWith('> '); });
    const start = Math.max(2, selected - window + 1);
    return [...compact.slice(0, 2), ...compact.slice(start, start + window),
        `  ${compact.length - window - 3} more lines · enlarge terminal to display`, footer];
}

export function statusSelectionCount({ status, profile, context }) {
    return models(status, profile, context).reduce((count, group) => { return count + group.sites.length; }, 0);
}

export default function statusDashboard(snapshot, { selection, detail, columns = 96, rows, error } = {}) {
    if (!snapshot) { return error ? fit(`Status unavailable: ${error.message}`, columns) : 'Loading status…'; }
    const { status, profile, load, context, observationError } = snapshot;
    const groups = models(status, profile, context);
    const sites = groups.flatMap((group) => { return group.sites; });
    const selected = selection === undefined ? undefined : sites[Math.max(0, Math.min(selection, sites.length - 1))];
    const lines = groups.filter((group) => { return !detail || !selected || group.sites.includes(selected); }).flatMap((group) => {
        const focused = detail && selected;
        const measured = observations(focused ? [selected] : group.sites, focused, observationError, load);
        const contents = focused ? siteDetail(group, selected, columns, measured) : overview(group, selected, { rows, columns }, measured);
        return [...contents, ''];
    });
    if (error) { lines.push(`Refresh failed: ${error.message}`); }
    if (selection !== undefined) { lines.push(detail ? 'Esc back · q quit' : '↑/↓ select · Enter details · q quit'); }
    return viewport(lines, rows).map((line) => { return fit(line, Math.max(16, columns)); }).join('\n').trimEnd();
}
