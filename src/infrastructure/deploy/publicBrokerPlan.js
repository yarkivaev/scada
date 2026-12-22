/** Public deployment output excludes controller credentials and Secret-backed definitions. */
export default function publicBrokerPlan(value) {
    if (Array.isArray(value)) { return value.map(publicBrokerPlan); }
    if (!value || typeof value !== 'object') {
        return typeof value === 'string' ? value.replace(/(?<protocol>amqps?|mqtts?|stomps?):\/\/[^@\s"]+@/gu, '$<protocol>://[redacted]@') : value;
    }
    return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
        if (key === 'definitions' && value.definitionsSecret) { return []; }
        if (key === 'brokerSecurity') {
            const { phase, definitionsSecret, runtimeSecret } = entry;
            return [[key, { phase, definitionsSecret, runtimeSecret }]];
        }
        return [[key, publicBrokerPlan(entry)]];
    }));
}
