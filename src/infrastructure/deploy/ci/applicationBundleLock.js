import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function readJson(directory, file) {
    return JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
}

function writeJson(directory, file, value) {
    writeFileSync(path.join(directory, file), JSON.stringify(value));
}

function selectDependencies(dependencies, policy) {
    const { privateDependencies, providedDependencies } = policy;
    Object.keys(dependencies).forEach((name) => {
        if (!privateDependencies.includes(name) && !providedDependencies.includes(name)) {
            throw new Error(`Classify added runtime dependency for application bundle: ${name}`);
        }
    });
    return Object.fromEntries(privateDependencies.map((name) => {
        if (!dependencies[name] || providedDependencies.includes(name)) {
            throw new Error(`Invalid private application dependency: ${name}`);
        }
        return [name, dependencies[name]];
    }));
}

export function stageApplicationLock(source, destination, policy) {
    const manifest = readJson(source, 'package.json');
    const lock = readJson(source, 'package-lock.json');
    const { name, version, type } = manifest;
    const dependencies = selectDependencies(manifest.dependencies || {}, policy);
    lock.packages[''] = { name, version, dependencies };
    writeJson(destination, 'package.json', { name, version, type, dependencies });
    writeJson(destination, 'package-lock.json', lock);
}

export function verifyApplicationLock(source, destination, excludedDependencies) {
    const original = readJson(source, 'package-lock.json').packages;
    const projected = readJson(destination, 'package-lock.json').packages;
    Object.entries(projected).filter(([entryPath]) => { return entryPath; }).forEach(([entryPath, entry]) => {
        const packageName = entryPath.split('node_modules/').at(-1);
        if (excludedDependencies.includes(packageName)) {
            throw new Error(`Application bundle must resolve ${packageName} from the runtime`);
        }
        const pinned = original[entryPath];
        if (!entry.integrity || entry.integrity !== pinned?.integrity ||
            entry.version !== pinned.version || entry.resolved !== pinned.resolved) {
            throw new Error(`Application dependency must match the source lock: ${entryPath}`);
        }
    });
}
