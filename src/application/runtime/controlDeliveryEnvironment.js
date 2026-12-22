function peerUrl(endpoint, secret) {
    const target = new URL(endpoint);
    const credentials = new URL(secret);
    if (target.protocol !== 'amqp:' || !['amqp:', 'amqps:'].includes(credentials.protocol)) { throw new TypeError('Invalid control broker endpoint'); }
    if (!credentials.username || decodeURIComponent(credentials.username) === 'guest') { throw new TypeError('Non-guest peer broker credentials required'); }
    if (!target.pathname) { target.pathname = credentials.pathname; }
    target.username = credentials.username;
    target.password = credentials.password;
    return target.toString();
}
/** DSL owns broker endpoints; deployment Secrets supply credentials. */
export default function controlDeliveryEnvironment(env, { secretPrefix = 'AMQP_URL_' } = {}) {
    if (!env.COLLECTOR_BROKER_ENDPOINTS) { return; }
    const endpoints = JSON.parse(env.COLLECTOR_BROKER_ENDPOINTS);
    for (const [name, endpoint] of Object.entries(endpoints)) {
        if (!name.startsWith(secretPrefix) || !/^[A-Z0-9_]+$/u.test(name.slice(secretPrefix.length)) || !Object.hasOwn(env, name) || !env[name]) { throw new TypeError('Missing control delivery credential Secret'); }
        env[name] = peerUrl(endpoint, env[name]);
    }
}
