import { parseArgs } from 'node:util';
import runApplication from './runApplication.js';

const options = {
    dsl: { type: 'string' },
    service: { type: 'string' },
    job: { type: 'string' }
};

export default async function applicationCommand(argv) {
    const separator = argv.indexOf('--');
    const args = separator < 0 ? [] : argv.slice(separator + 1);
    const { values: { dsl, service, job } } = parseArgs({
        args: separator < 0 ? argv : argv.slice(0, separator), options
    });
    if (Boolean(service) === Boolean(job)) { throw new Error('choose exactly one --service or --job'); }
    if (!dsl) { throw new Error('scada run requires --dsl'); }
    await runApplication(dsl, { kind: service ? 'service' : 'job', name: service ?? job, args });
}
