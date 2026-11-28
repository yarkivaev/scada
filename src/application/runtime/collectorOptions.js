const flags = new Map([['--dsl', 'file'], ['--cluster', 'cluster'], ['--adapter', 'adapter'], ['--stream', 'stream'], ['--generation', 'generation']]);
function argument(options, argv, index) {
    const flag = argv[index];
    if (flag === '--render') { options.render = true; return 0; }
    const key = flags.get(flag);
    if (!key && flag !== '--task') { throw new TypeError(`Unknown collector option ${flag}`); }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) { throw new TypeError(`Missing value for ${flag}`); }
    if (flag === '--task') { options.tasks.push(value); }
    else { options[key] = key === 'generation' ? Number(value) : value; }
    return 1;
}
/** Explicit DSL selection; no protocol-specific environment translation. */
export default function collectorOptions(argv) {
    const options = { tasks: [], render: false };
    for (let index = 0; index < argv.length; index += 1) { index += argument(options, argv, index); }
    if (!options.file) { throw new TypeError('--dsl is required for DSL options'); }
    if (options.generation !== undefined && (!Number.isSafeInteger(options.generation) || options.generation < 0)) { throw new TypeError('Invalid generation'); }
    if (new Set(options.tasks).size !== options.tasks.length) { throw new TypeError('Duplicate task selection'); }
    return options;
}
