import { readFileSync } from 'node:fs';
import { release } from '@yarkivaev/fleet/install';
import { hash } from './guards.js';

const files = ['access', 'bootstrap', 'adapter', 'assets', 'database', 'embedded', 'guards', 'patch', 'lifecycle', 'names', 'resources',
    'start', 'state', 'store', 'transport', 'volume', 'volumeWorker'];

export function fleetBundle({ cluster, voters, prefix }) {
    const data = {};
    const engine = release().data;
    for (const file of ['index.js', 'memory.js', 'target.js', 'kube.js']) { data[file] = engine[file]; }
    data['policy.js'] = `export const policy = ${JSON.stringify({ cluster, voters, prefix })};\n`;
    for (const name of files) {
        const file = `${name}.js`;
        data[file] = readFileSync(new URL(file, import.meta.url), 'utf8')
            .replaceAll("'@yarkivaev/fleet/kubernetes'", "'./kube.js'").replaceAll("'@yarkivaev/fleet'", "'./index.js'");
    }
    return { apiVersion: 'v1', kind: 'ConfigMap', immutable: true, data,
        metadata: { namespace: 'scada-edge', name: `edge-controller-fleet-${hash(data).slice(0, 24)}` } };
}
