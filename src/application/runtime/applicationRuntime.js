import { dirname, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import readDocumentFile from '../deploy/readDocumentFile.js';

const identifier = z.string().regex(/^[a-z0-9][a-z0-9-]*$/u);
const qualified = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/u;
const workload = z.strictObject({
    driver: z.string().regex(qualified),
    profile: identifier.optional(),
    config: z.record(z.string(), z.unknown()).default({}),
    args: z.array(z.string()).default([])
});
const runtimeDocument = z.strictObject({
    modules: z.array(z.strictObject({ id: identifier, entry: z.string().min(1) })).default([]),
    configProfiles: z.record(identifier, z.record(z.string(), z.unknown())).default({}),
    services: z.record(identifier, workload).default({}),
    jobs: z.record(identifier, workload).default({}),
    artifacts: z.record(z.string(), z.unknown()).optional()
});

function moduleEntries(modules) {
    const entries = new Map();
    for (const { id, entry } of modules) {
        if (id === 'core' || entries.has(id)) { throw new Error(`reserved or duplicate module ${id}`); }
        if (!['.js', '.mjs'].includes(extname(entry)) || /^[a-z]+:/iu.test(entry)) {
            throw new Error(`module ${id} must name a local JavaScript file`);
        }
        entries.set(id, entry);
    }
    return entries;
}

function moduleResolver(file, entries, core) {
    const moduleCache = new Map([['core', Promise.resolve(core)]]);
    return (id) => {
        if (!moduleCache.has(id)) {
            const entry = entries.get(id);
            if (!entry) { throw new Error(`unknown module ${id}`); }
            const url = pathToFileURL(resolve(dirname(file), entry));
            moduleCache.set(id, import(url).then(({ default: extension }) => {
                if (!extension || typeof extension !== 'object') {
                    throw new TypeError(`module ${id} requires a default extension export`);
                }
                return extension;
            }));
        }
        return moduleCache.get(id);
    };
}

async function resolveExport(name, field, load) {
    if (typeof name !== 'string' || !qualified.test(name)) { throw new TypeError(`invalid ${field} reference`); }
    const [module, key] = name.split('/');
    const values = (await load(module))[field];
    if (!values || !Object.hasOwn(values, key)) { throw new Error(`unknown ${field} reference ${name}`); }
    return values[key];
}

async function configuration(value, load) {
    if (Array.isArray(value)) { return Promise.all(value.map((item) => { return configuration(item, load); })); }
    if (!value || typeof value !== 'object') { return value; }
    if (Object.keys(value).length === 1 && Object.hasOwn(value, '$export')) {
        return resolveExport(value.$export, 'bindings', load);
    }
    const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => {
        return [key, await configuration(item, load)];
    }));
    return Object.fromEntries(entries);
}

/** Execute exactly one service or job declared by a trusted application bundle. */
export default async function applicationRuntime(file, { kind, name, args = [] }, {
    core, env = process.env, write = (body) => { process.stdout.write(body); }
}) {
    if (!['service', 'job'].includes(kind)) { throw new TypeError('expected service or job'); }
    const { modules, configProfiles, services, jobs } = runtimeDocument.parse(readDocumentFile(file));
    const declarations = kind === 'service' ? services : jobs;
    if (!Object.hasOwn(declarations, name)) { throw new Error(`unknown ${kind} ${name}`); }
    const selected = declarations[name];
    if (selected.profile && !Object.hasOwn(configProfiles, selected.profile)) { throw new Error(`unknown configuration profile ${selected.profile}`); }
    const load = moduleResolver(file, moduleEntries(modules), core);
    const driver = await resolveExport(selected.driver, `${kind}s`, load);
    if (typeof driver !== 'function') { throw new TypeError(`driver ${selected.driver} must be a function`); }
    const config = await configuration({ ...(selected.profile && configProfiles[selected.profile]), ...selected.config }, load);
    return driver({ config, args: [...selected.args, ...args], env, write, file });
}
