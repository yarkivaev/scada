/** Run the configured history maintenance request from a bounded job. */
export default async function historyPurgeJob({ config, env }) {
    if (!env.HISTORY_URL || !env.HISTORY_TOKEN || !config.machine) {
        throw new Error('history purge requires HISTORY_URL, HISTORY_TOKEN and a machine selector');
    }
    const endpoint = new URL('v1/history/purge', `${env.HISTORY_URL.replace(/\/$/u, '')}/`);
    const response = await fetch(endpoint, {
        method: 'POST',
        signal: AbortSignal.timeout(config.timeoutMs ?? 240000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.HISTORY_TOKEN}` },
        body: JSON.stringify({ machine: config.machine })
    });
    if (!response.ok) { throw new Error(`History purge failed: ${response.status}`); }
}
