import { dirname, resolve } from 'node:path';

function writeJson(write, value) {
    write(`${JSON.stringify(value)}\n`);
}

async function collector({ config, args, env, write, file, bounded }) {
    const { default: createRegistry } = await import('./createRegistry.js');
    const { default: collectorDslManifest } = await import('./collectorDslManifest.js');
    const { launchCollectorCommand } = await import('./collectorLaunch.js');
    const { registry = createRegistry, manifest = collectorDslManifest(), document, task, ...options } = config;
    const declared = document ? ['--dsl', resolve(dirname(file), document)] : [];
    if (task) { declared.push('--task', task); }
    if ((document && args.includes('--dsl')) || (task && args.includes('--task'))) {
        throw new Error('collector document or task is fixed by the workload');
    }
    return launchCollectorCommand([...declared, ...args], { registry, manifest, ...options, env, write, requireOnce: bounded });
}

async function postgresRuntime({ config, env, write }) {
    const { verificationSql, ...role } = config;
    if (typeof verificationSql !== 'string' || !verificationSql.trim()) {
        throw new TypeError('postgres-runtime requires verificationSql');
    }
    const { default: prepareRuntimeRole } = await import('../../infrastructure/persistence/pg/prepareRuntimeRole.js');
    try {
        const output = await prepareRuntimeRole(env.POSTGRES_ADMIN_URL, env.POSTGRES_URL, {
            ...role, verify(client) { return client.query(verificationSql); }
        });
        writeJson(write, output);
    } catch (error) {
        throw new Error(`PostgreSQL runtime authentication failed (${error.code ?? error.name})`, { cause: error });
    }
}

async function telemetry({ args, config, env, write }) {
    if ((config.command && args.length) || (config.mode && args.length > 1)) {
        throw new Error('telemetry command or mode is fixed by the job');
    }
    const [command = config.command, mode = config.mode, ...rest] = args;
    if (command === 'replay' && !mode) {
        const { default: replay } = await import('../../infrastructure/ingest/telemetry/replayStoredTelemetry.js');
        writeJson(write, await replay(env));
    } else if (command === 'backfill' && !rest.length) {
        const { default: backfill } = await import('../siteRuntime/telemetryBackfillCommand.js');
        await backfill(env, mode, { admission: config.admission, usage: 'scada run --job telemetry' });
    } else {
        throw new TypeError('telemetry requires backfill or replay');
    }
}

async function site(context) {
    const { default: siteServer } = await import('../siteServer.js');
    const { options, ready } = await context.config.configure(context);
    const running = await siteServer(options);
    await ready?.(running);
}

export default {
    services: {
        site,
        collector,
        async 'catalog-controller'() {
            const { startCatalogController } = await import('../../infrastructure/deploy/highAvailability/catalogReconciler.js');
            return startCatalogController();
        },
        async controller({ env }) {
            const { default: controllerRuntime } = await import('../control/controllerRuntime.js');
            return controllerRuntime(env);
        },
        async 'supervisor-sink'({ env }) {
            const { default: sink } = await import('../runSupervisorSink.js');
            return sink(env);
        },
        async 'edge-telemetry'(context) {
            const { default: edgeTelemetry } = await import('../../infrastructure/deploy/edgeTelemetryApplication.js');
            return edgeTelemetry(context);
        },
        async 'history-receiver'({ config, env }) {
            const { runHistoryReceiver, replicaHistoryStore } = await import('../../infrastructure/deploy/highAvailability/index.js');
            const { historyOptions, history = (pool, options) => {
                return replicaHistoryStore(pool, { ...historyOptions, ...options });
            }, ...settings } = config;
            return runHistoryReceiver(env, { ...settings, history });
        }
    },
    jobs: {
        collector(context) { return collector({ ...context, bounded: true }); },
        async 'control-plane'({ config, file, args, env }) {
            const { default: controlPlaneCli } = await import('../../infrastructure/deploy/controlPlaneCli.js');
            const defaultFile = resolve(dirname(file), config.document);
            return controlPlaneCli(config.plan, { defaultFile, defaultTarget: config.target }, args, env);
        },
        'postgres-runtime': postgresRuntime,
        telemetry,
        async 'history-purge'(context) {
            const { default: purge } = await import('./historyPurgeJob.js');
            return purge(context);
        },
        async deployment(context) {
            const { default: execute } = await import('./deploymentApplicationJob.js');
            return execute(context);
        },
        async storage(context) {
            const { default: execute } = await import('./storageApplicationJob.js');
            return execute(context);
        }
    }
};
