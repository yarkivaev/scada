/**
 * Picks the HTTP port for the analytics MCP process.
 *
 * ANALYTICS_MCP_PORT wins. PORT is the infra fallback. Default is 3100.
 *
 * @param {NodeJS.ProcessEnv} env - process environment
 * @returns {number} listen port
 *
 * @example
 *   analyticsMcpPort({ ANALYTICS_MCP_PORT: '3100' });
 */
export default function analyticsMcpPort(env) {
    if (env.ANALYTICS_MCP_PORT) {
        return Number(env.ANALYTICS_MCP_PORT);
    }
    if (env.PORT) {
        return Number(env.PORT);
    }
    return 3100;
}
