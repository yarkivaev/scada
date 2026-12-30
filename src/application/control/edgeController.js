/** One owner for broker writes. The scheduler receives only its own credentials. */
export function schedulerEnvironment(env, settings) {
    if (!settings.node || settings.node !== env.CONTROL_NODE_ID) { throw new Error('Queue and scheduler node mismatch'); }
    if (env.EDGE_SCHEDULER_ENABLED === 'false') { return null; }
    if (!settings.topology || settings.allowWrites !== true || env.EDGE_SCHEDULER_ENABLED !== 'true' || env.RABBITMQ_MANAGEMENT || !['true', 'false'].includes(env.CONTROL_CLASSIFY_APPLY)) {
        throw new Error('Expected explicit scheduler mode with managed topology and explicit replica ownership');
    }
    return Object.fromEntries(Object.entries(env).filter(([key]) => { return key.startsWith('CONTROL_'); }));
}

function observations() {
    const states = new Map();
    function track(name) {
        states.set(name, 0);
        return (run) => {
            return async (...args) => {
                try {
                    const result = await run(...args);
                    states.set(name, 1);
                    return result;
                } catch (error) {
                    states.set(name, 0);
                    throw error;
                }
            };
        };
    }
    function metrics() {
        return [...states].map(([name, value]) => {
            return `scada_edge_reconciliation_success{module="${name}"} ${value}\n`;
        }).join('');
    }
    return { track, metrics };
}

export async function edgeController(env, settings, { queues, scheduler, onAssignmentSnapshot }) {
    const control = schedulerEnvironment(env, settings);
    const start = control && scheduler(control);
    const { track, metrics } = observations();
    const queueEnv = Object.fromEntries(Object.entries(env).filter(([key]) => { return !key.startsWith('CONTROL_'); }));
    const broker = await queues(queueEnv, { settings, metrics, observe: track('queues') });
    try {
        const catalog = start && start({ schedule: track('scheduler'), classify: track('classify'),
            ...(onAssignmentSnapshot && { onAssignmentSnapshot }) });
        let stopped;
        return {
            stop() {
                stopped ??= Promise.all([broker, catalog].filter(Boolean).map(async (service) => { await service.stop(); }));
                return stopped;
            }
        };
    } catch (error) {
        await broker.stop();
        throw error;
    }
}
