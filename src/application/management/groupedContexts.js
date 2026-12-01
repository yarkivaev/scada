import { contextState } from './topologyStatus.js';

function groupState(members) {
    if (members.every(({ state }) => { return state === 'unknown'; })) {
        return 'unknown';
    }
    return members.every(({ state }) => { return state === 'ready'; }) ? 'ready' : 'degraded';
}

async function describeGroup(name, names, describe) {
    if (!names) {
        return { name, error: 'unknown context' };
    }
    const results = await Promise.all(names.map((member) => { return describe(member); }));
    const members = results.map((result) => {
        return { name: result.name, state: contextState(result), ...(result.error && { error: result.error }) };
    });
    const components = results.flatMap((result) => {
        return (result.components ?? []).map(({ id, state }) => { return { id: `${result.name}/${id}`, state }; });
    });
    return { name, state: groupState(members), components, members };
}

async function groupLogs(names, component, tail, targetOf) {
    const separator = component.indexOf('/');
    const name = component.slice(0, separator);
    if (separator < 0 || !names.includes(name)) {
        throw new Error('unknown component');
    }
    return { logs: await targetOf(name).adapter.logs(component.slice(separator + 1), tail) };
}

/** Expose concrete targets through named, read-only groups. */
export default function groupedContexts(groups, describe, targetOf) {
    return async ({ action, context, component, tail, forwarded }) => {
        if (action === 'contexts') {
            return { contexts: Array.from(groups.keys(), (name) => { return { name, runtime: 'group' }; }) };
        }
        if (action === 'components' || action === 'status') {
            const names = context ? [context] : Array.from(groups.keys());
            return { contexts: await Promise.all(names.map((name) => {
                return describeGroup(name, forwarded ? undefined : groups.get(name), describe);
            })) };
        }
        const names = groups.get(context);
        if (!names || forwarded) {
            throw new Error('unknown context');
        }
        if (action === 'logs') {
            return groupLogs(names, component, tail, targetOf);
        }
        throw new Error('grouped contexts are read-only');
    };
}
