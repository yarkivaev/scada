import command from './command.js';

/** Read JSON from one configured Kubernetes Service through its API server. */
export default async function kubeObservation({ context, namespace, service, port }, endpoint, run = command) {
    const root = `/api/v1/namespaces/${namespace}/services/http:${service}:${port}/proxy`;
    const raw = await run('kubectl', ['get', `--context=${context}`, '--request-timeout=5s', '--raw',
        `${root}${endpoint}`], 6000);
    return JSON.parse(raw);
}
