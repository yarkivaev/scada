import { createHash } from 'node:crypto';
import operateRemote from './operateKiosk.js';
import renderResources from './renderKioskResources.js';

const restartAnnotation = 'kubectl.kubernetes.io/restartedAt';

function between(value, minimum, maximum) {
    return Number.isInteger(value) && value >= minimum && value <= maximum;
}

function checkSettings(config) {
    if (!config || !/^[a-z_][a-z0-9_-]*$/u.test(config.audioUser ?? '') || !between(config.volumePercent, 0, 100)
        || !between(config.audioCard, 0, 32) || !between(config.debugPort, 1, 65535)) {
        throw new TypeError('Invalid kiosk audio/browser settings');
    }
}

function browserTarget(host, nodeAddress, config, policy, targetPattern) {
    const match = targetPattern.exec(host ?? '');
    if (!match) { throw new TypeError('Exact kiosk target required'); }
    checkSettings(config);
    const url = new URL(config.url.replace('{number}', match[1]));
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', nodeAddress].includes(url.hostname)
        || url.username || url.password || url.port !== policy.port || url.hash
        || (url.search && url.search !== policy.query.replace('{number}', match[1])) || !/^[\w/.-]*$/u.test(url.pathname)) {
        throw new TypeError('Invalid kiosk HMI URL');
    }
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(nodeAddress ?? '')) { throw new TypeError('Invalid kiosk node address'); }
    return { ...config, url: url.href, host, nodeAddress };
}

function browserObjects(plan, declaration, policy) {
    const objects = renderResources(declaration);
    for (const object of objects.filter(({ kind }) => { return kind === 'DaemonSet'; })) {
        const pod = object.spec.template.metadata;
        for (const metadata of [object.metadata, pod]) {
            metadata.labels = { ...metadata.labels, [policy.workloadLabel]: plan.host };
        }
        delete pod.annotations?.[restartAnnotation];
    }
    objects.find(({ metadata }) => { return metadata.name === policy.urlConfigMap; }).data.url = plan.url;
    const browser = objects.find(({ metadata }) => { return metadata.name === policy.browser; });
    browser.spec.template.metadata.annotations[policy.checksumAnnotation] = createHash('sha256').update(plan.url).digest('hex');
    return objects;
}

/** Project the declared browser resources and connect per-installation SSH credentials. */
export default function kioskDeployment(policy, declaration) {
    const targetPattern = new RegExp(policy.targetPattern, 'u');
    return {
        kioskPlan(host, nodeAddress, config) { return browserTarget(host, nodeAddress, config, policy, targetPattern); },
        kioskObjects(plan) { return browserObjects(plan, declaration, policy); },
        operateKiosk(plan, action, execute, environment = process.env) {
            const ssh = Object.fromEntries(Object.entries(policy.sshEnvironment ?? {}).map(([key, name]) => {
                return [key, environment[name]];
            }));
            return operateRemote(plan, action, { execute, environment, ssh });
        }
    };
}
