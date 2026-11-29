import { fileURLToPath } from 'node:url';
import applicationRuntime from './applicationRuntime.js';
import core from './applicationDrivers.js';

/** Start one workload from an application manifest and the built-in capability registry. */
export default function runApplication(file, selection, { env, write } = {}) {
    const path = file instanceof URL ? fileURLToPath(file) : file;
    return applicationRuntime(path, selection, { core, env, write });
}
