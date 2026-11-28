import runCollector from './runCollector.js';
import collectorOptions from './collectorOptions.js';
import controlDeliveryEnvironment from './controlDeliveryEnvironment.js';

/** Run a live or bounded manifest while preserving the same reload path. */
export async function collectorLaunch(options, registry, manifest, { run = runCollector, env = process.env } = {}) {
    if (env.COLLECTOR_MANIFEST || env.COLLECTOR_MANIFEST_PATH) { throw new TypeError('Choose DSL or compiled manifest, not both'); }
    const initial = manifest(options);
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

/** Run the collector command with the application's registry and manifest bindings. */
export async function launchCollectorCommand(argv, {
    registry, manifest, delivery, env = process.env, run = runCollector,
    write = (body) => { process.stdout.write(body); }
}) {
    controlDeliveryEnvironment(env, delivery);
    const adapters = registry();
    if (argv.some((arg) => { return arg.startsWith('--'); })) {
        const result = await collectorLaunch(collectorOptions(argv), adapters, manifest, { run, env });
        if (result) { write(`${JSON.stringify(result, null, 2)}\n`); }
    } else { await run({ registry: adapters, env, argv }); }
}
