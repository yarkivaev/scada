import { readFileSync } from 'node:fs';

function argument(declaration, raw) {
    const value = raw ?? declaration.default;
    if (value === undefined) { return undefined; }
    if (declaration.type === 'json-file') { return JSON.parse(readFileSync(value, 'utf8')); }
    if (declaration.type === 'number') {
        const number = Number(value);
        if (!Number.isFinite(number)) { throw new TypeError(`invalid number for ${declaration.key}`); }
        return number;
    }
    return value;
}

/** Execute declared maintenance operations, mapping positional values to typed parameters. */
export default async function storageApplicationJob({ args, config, write }) {
    const [command, target, action, ...values] = args;
    if (!target || !Object.hasOwn(config.operations, command)) {
        throw new Error('storage requires a declared operation and a target');
    }
    const { run, defaultAction, parameters = [], errorSummary } = config.operations[command];
    if (values.length > parameters.length) { throw new Error(`too many arguments for storage operation ${command}`); }
    const options = Object.fromEntries(parameters.map((declaration, index) => {
        return [declaration.key, argument(declaration, values[index])];
    }));
    try {
        write(`${JSON.stringify(await run(target, action ?? defaultAction, options))}\n`);
    } catch (error) {
        if (!errorSummary) { throw error; }
        throw new Error(`${errorSummary}: ${error.code ?? error.name}`, { cause: error });
    }
}
