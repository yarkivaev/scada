import paths from '../deploy/paths.js';

/** Find the unique namespace path for a measurement of the requested machine. */
export default function measurementTopic(machine, key, document, listed) {
    const available = Array.isArray(listed) ? listed : paths(document);
    const matches = available.filter((item) => { return item.endsWith(`/${key}`) && item.split('/').includes(machine); });
    if (matches.length !== 1) { throw new Error(`measurement topic unknown key ${key} on ${machine}`); }
    return matches[0];
}
