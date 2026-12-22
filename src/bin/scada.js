#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import loadText from '../application/management/loadText.js';
import terminalLabel from '../application/management/terminalLabel.js';
import statusDashboard, { statusSelectionCount } from '../application/management/statusDashboard.js';
import topologyText from '../application/management/topologyText.js';
import management from '../application/management/management.js';
import readInventory from '../infrastructure/management/inventory.js';
import managementServer from '../infrastructure/management/server.js';
import { request, send } from '../infrastructure/management/protocol.js';
import { loadStatusSnapshot, readStatusProfile } from '../infrastructure/management/statusSnapshot.js';
import statusWatch from '../infrastructure/management/statusWatch.js';

const usage = `Usage:
  scada contexts
  scada status [--context NAME] [--watch] [--topology PATH]
  scada load [--context SITE]
  scada get components [--context NAME]
  scada logs COMPONENT --context NAME [--tail LINES]
  scada plan --context NAME
  scada apply --context NAME
  scada run --dsl PATH --service NAME [-- ARGUMENTS]
  scada run --dsl PATH --job NAME [-- ARGUMENTS]

Client options: --server URL (or SCADA_SERVER), --output text|json
Client credential: SCADA_TOKEN

  scada serve --config PATH [--host HOST] [--port PORT] [--cert PATH --key PATH]

Server credentials: SCADA_TOKEN (read/write), SCADA_READ_TOKEN (read only)
`;

const clientOptions = {
    server: { type: 'string' },
    context: { type: 'string' },
    output: { type: 'string', default: 'text' },
    tail: { type: 'string' },
    watch: { type: 'boolean', default: false },
    topology: { type: 'string' }
};
const serverOptions = {
    config: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8080' },
    cert: { type: 'string' },
    key: { type: 'string' }
};

function commandOf([verb, arg, ...rest], { context, tail }) {
    if (rest.length || (verb === 'get' && arg !== 'components') ||
        (arg !== undefined && !['logs', 'get'].includes(verb)) || (tail !== undefined && verb !== 'logs') ||
        (verb === 'contexts' && context !== undefined)) {
        throw new Error('invalid command arguments; see scada --help');
    }
    const action = verb === 'get' ? 'components' : verb;
    const result = request.safeParse({
        action,
        ...(context !== undefined && { context }),
        ...(verb === 'logs' && { component: arg, tail: tail === undefined ? undefined : Number(tail) })
    });
    if (!result.success) {
        throw new Error('invalid command arguments; see scada --help');
    }
    return result.data;
}

function groupRows(name, state, members, components) {
    return [`${name}\t${state}`, ...members.map((member) => {
        const row = `${name}\t${member.name}\t${member.state}`;
        return member.error ? `${row}\t${terminalLabel(member.error)}` : row;
    }), ...components.map((component) => {
        return `${name}\t${terminalLabel(component.id)}\t${component.state}`;
    })];
}

function textOf({ contexts, changes, logs, topology, load }) {
    if (topology) {
        return topologyText(topology);
    }
    if (load) {
        return loadText(load);
    }
    if (contexts) {
        return contexts.flatMap(({ name, runtime, components, error, state: readiness, members }) => {
            if (members) {
                return groupRows(name, readiness, members, components);
            }
            if (components?.length) {
                return components.map(({ id, state }) => { return `${name}\t${id}\t${state}`; });
            }
            return [`${name}\t${runtime ?? error ?? 'no components'}`];
        }).join('\n');
    }
    if (changes) {
        return changes.length ? changes.map(({ id, action }) => { return `${id}\t${action}`; }).join('\n') : 'no changes';
    }
    return logs;
}

function contextUnhealthy({ error, components, state: readiness }) {
    if (readiness) {
        return readiness !== 'ready';
    }
    return Boolean(error) || !components?.length || components.some(({ state }) => { return state !== 'ready'; });
}

function unhealthy(result) {
    return result.topology ? result.topology.state !== 'ready' : result.contexts.some(contextUnhealthy);
}

function incompleteLoad({ brokers, metrics }) {
    return brokers.some(({ error }) => { return Boolean(error); }) ||
        metrics.some((source) => { return source.error || source.metrics.some(({ error }) => { return Boolean(error); }); });
}

function validateStatusOptions(command, { output, watch, topology }) {
    if ((watch || topology) && (command.action !== 'status' || output !== 'text')) {
        throw new Error('--watch and --topology require text status');
    }
}

async function statusOutput(url, token, command, values) {
    const profile = await readStatusProfile(values.topology ?? process.env.SCADA_STATUS_TOPOLOGY);
    if (values.watch) {
        if (!process.stdin.isTTY || !process.stdout.isTTY) { throw new Error('--watch requires an interactive terminal'); }
        return statusWatch({ fetchSnapshot: (options) => { return loadStatusSnapshot(url, token, command, profile, options); },
            render: statusDashboard, getSelectionCount: statusSelectionCount, interval: 10000 });
    }
    const result = await send(url, token, command);
    const grouped = result.contexts?.some(({ members }) => { return members; });
    const text = grouped ? statusDashboard(await loadStatusSnapshot(url, token, command, profile, { status: result }),
        { columns: process.stdout.columns }) : textOf(result);
    process.stdout.write(`${text}\n`);
    if (unhealthy(result)) { process.exitCode = 1; }
    return undefined;
}

async function client(args) {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: clientOptions });
    const command = commandOf(positionals, values);
    const url = values.server ?? process.env.SCADA_SERVER;
    const { SCADA_TOKEN: token } = process.env;
    if (!url || !token || !['text', 'json'].includes(values.output)) {
        throw new Error('set --server (or SCADA_SERVER), SCADA_TOKEN and use text or json output');
    }
    validateStatusOptions(command, values);
    if (command.action === 'status' && values.output === 'text') { return statusOutput(url, token, command, values); }
    const result = await send(url, token, command);
    const text = values.output === 'json' ? JSON.stringify(result) : textOf(result);
    process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
    if ((command.action === 'status' && unhealthy(result)) || (result.load && incompleteLoad(result.load))) {
        process.exitCode = 1;
    }
    return undefined;
}

async function serve(args) {
    const { values: { config, host, port, cert, key } } = parseArgs({ args, options: serverOptions });
    if (!config || Boolean(cert) !== Boolean(key) || !/^\d{1,5}$/u.test(port) || Number(port) > 65535) {
        throw new Error('serve requires --config and accepts --port 0-65535 and a --cert/--key pair');
    }
    const { targets, topology, network, groups } = await readInventory(config, process.env);
    const tls = cert ? { cert: await readFile(cert), key: await readFile(key) } : undefined;
    const { address, server } = await managementServer(management(targets, topology, network, groups), {
        host, port: Number(port), tls, token: process.env.SCADA_TOKEN, readToken: process.env.SCADA_READ_TOKEN
    });
    function close() {
        server.close();
    }
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
    process.stdout.write(`${address}\n`);
}

const args = process.argv.slice(2);
try {
    if (args.length === 0 || (args[0] !== 'run' && args.includes('--help')) || args[0] === 'help') {
        process.stdout.write(usage);
    } else if (args[0] === 'run') {
        const { default: applicationCommand } = await import('../application/runtime/applicationCommand.js');
        await applicationCommand(args.slice(1));
    } else if (args[0] === 'serve') {
        await serve(args.slice(1));
    } else {
        await client(args);
    }
} catch (error) {
    process.stderr.write(`scada: ${error.message}\n`);
    process.exitCode = Number.isInteger(error.status) && error.status > 0 ? error.status : 1;
}
