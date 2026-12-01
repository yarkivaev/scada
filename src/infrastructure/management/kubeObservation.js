import command from './command.js';

/** Read JSON from one configured Kubernetes Service through its API server. */
export default async function kubeObservation({ context, namespace, service, port }, endpoint, run = command) {
    const root = `/api/v1/namespaces/${namespace}/services/http:${service}:${port}/proxy`;
    // The process deadline also bounds the request without forwarding kubectl's timeout query.
    const raw = await run('kubectl', ['get', `--context=${context}`, '--raw',
        `${root}${endpoint}`], 6000);
    return JSON.parse(raw);
}
