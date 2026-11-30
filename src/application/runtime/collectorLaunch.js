import runCollector from './runCollector.js';
import collectorOptions from './collectorOptions.js';
import controlDeliveryEnvironment from './controlDeliveryEnvironment.js';

/** Run a live or bounded manifest while preserving the same reload path. */
export async function collectorLaunch(options, registry, manifest, { run = runCollector, env = process.env, requireOnce = false } = {}) {
    if (env.COLLECTOR_MANIFEST || env.COLLECTOR_MANIFEST_PATH) { throw new TypeError('Choose DSL or compiled manifest, not both'); }
    const initial = manifest(options);
    if (requireOnce && initial.execution?.mode !== 'once') { throw new Error('collector jobs require an explicit one-shot task'); }
    if (options.render) {
        for (const { spec } of initial.assignments) {
            // Match runtime validation order and stop on the first invalid assignment.
            // eslint-disable-next-line no-await-in-loop
            await registry.get(spec.adapter).validate(spec);
        }
        return initial;
    }
    const collector = await run({ registry, env, startTimeoutMs: initial.execution?.startTimeoutMs,
        manifestReader(_env, _argv, status) { return manifest(options, status); } });
    if (initial.execution?.mode === 'once') { await collector.stop(); }
    return null;
}

function checkAssignmentSource(source, options, argv, env) {
    if (source === undefined) { return; }
    if (source !== 'controlPlane') { throw new TypeError('Unknown collector assignment source'); }
    if (options) {
        if (!options.tasks.length) { throw new TypeError('Control-managed collectors only support explicit DSL selection for named tasks'); }
        if (!options.render && env.COLLECTOR_CONTROL_ENDPOINTS) { throw new TypeError('Cannot combine a named task with a controller'); }
        return;
    }
    if (argv.length || env.COLLECTOR_MANIFEST || env.COLLECTOR_MANIFEST_PATH) {
        throw new TypeError('Control-managed collectors cannot start an independent assignment manifest');
    }
    if (!env.COLLECTOR_CONTROL_ENDPOINTS) { throw new TypeError('Control-managed collectors require control endpoints'); }
}

/** Run the collector command with the application's registry and manifest bindings. */
export async function launchCollectorCommand(argv, {
    registry, manifest, delivery, assignmentSource, env = process.env, run = runCollector,
    requireOnce = false,
    write = (body) => { process.stdout.write(body); }
}) {
    const options = argv.some((arg) => { return arg.startsWith('--'); }) ? collectorOptions(argv) : undefined;
    checkAssignmentSource(assignmentSource, options, argv, env);
    controlDeliveryEnvironment(env, delivery);
    const adapters = registry();
    if (options) {
        const result = await collectorLaunch(options, adapters, manifest, { run, env, requireOnce });
        if (result) { write(`${JSON.stringify(result, null, 2)}\n`); }
    } else {
        if (requireOnce) { throw new Error('collector jobs require explicit DSL selection'); }
        await run({ registry: adapters, env, argv });
    }
}
