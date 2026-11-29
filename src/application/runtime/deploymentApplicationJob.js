import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import readDeploymentDocument from '../deploy/readDeploymentDocument.js';

const options = { document: { type: 'string' }, 'backend-only': { type: 'boolean' } };

function input([target, action, cluster, artifact], { positionals, values }, config) {
    if (!target || !Object.hasOwn(config.targets, target) || positionals.length > 4) {
        throw new Error('deployment requires a declared target and accepts [action] [cluster] [artifact]');
    }
    const policy = config.targets[target] ?? {};
    if (values['backend-only'] && !policy.backendOnly) { throw new Error(`--backend-only is unavailable for ${target}`); }
    if (values.document && !policy.document) { throw new Error(`--document is unavailable for ${target}`); }
    if (artifact && !policy.artifact) { throw new Error(`artifact is unavailable for ${target}`); }
    return { target, action: action ?? config.action ?? 'render', cluster, artifact, policy };
}

/** Dispatch configured deployment commands with evidence and scope kept explicit. */
export default async function deploymentApplicationJob({ args, config, write }) {
    const parsed = parseArgs({ args, options, allowPositionals: true });
    const { target, action, cluster, artifact, policy } = input(parsed.positionals, parsed, config);
    const document = parsed.values.document ? readDeploymentDocument(parsed.values.document) : undefined;
    const handler = policy.actions && Object.hasOwn(policy.actions, action) ? policy.actions[action] : undefined;
    if (handler) {
        write(`${JSON.stringify(await handler({ cluster, document }))}\n`);
        return;
    }
    const evidence = policy.artifact === 'evidence' && artifact ? JSON.parse(readFileSync(artifact, 'utf8')) : undefined;
    const output = await config.run(target, action === 'plan' ? 'plan' : 'deploy', {
        cluster, action, document, evidence, backendOnly: parsed.values['backend-only'],
        release: policy.artifact === 'release' ? artifact : undefined
    });
    if (action === 'plan') { write(`${JSON.stringify(output, null, 2)}\n`); } else if (output) { write(output); }
}
