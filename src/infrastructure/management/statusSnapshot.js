import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { contextName, send } from './protocol.js';

const profileSchema = z.strictObject({
    groups: z.record(contextName, z.strictObject({
        sites: z.array(z.strictObject({ name: contextName, role: z.string().optional() })),
        flows: z.array(z.strictObject({
            from: contextName, to: contextName, kind: z.string().min(1), streams: z.int().nonnegative().optional()
        }))
    }))
});

export async function readStatusProfile(file) {
    if (!file) { return undefined; }
    const parsed = profileSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
    if (!parsed.success) { throw new TypeError('Invalid status topology profile'); }
    return parsed.data;
}

export async function loadStatusSnapshot(url, token, command, profile, { status, signal } = {}) {
    const result = status ?? await send(url, token, command, { signal });
    const snapshot = { status: result, context: command.context, profile };
    if (!result.topology && !result.contexts.some(({ members }) => { return members; })) { return snapshot; }
    const timeout = AbortSignal.timeout(12000);
    const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
    const scope = result.contexts?.find(({ name, members }) => { return name === command.context && members; })?.name;
    try {
        const observations = await send(url, token, { action: 'load', ...(scope && { context: scope }) }, options);
        return { ...snapshot, load: observations.load };
    } catch (error) {
        if (error.message === 'no load sources for this site or source name') { return snapshot; }
        return { ...snapshot, observationError: error.message };
    }
}
