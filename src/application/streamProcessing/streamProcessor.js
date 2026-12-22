import { z } from 'zod';
import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import { checkpointTask } from './checkpointIdentity.js';
import { processingError } from './processingError.js';

const json = z.json();
const id = z.string().trim().min(1).max(240);
const inputId = z.string().min(1).max(240);
const methods = ['claim', 'load', 'commit', 'renew', 'release'];

function checkVersion(checkpoint, version) {
    if (checkpoint?.protocol !== 1 || checkpoint.version !== version) {
        throw processingError('INCOMPATIBLE_PROCESSOR_VERSION', 'The assigned processor version cannot restore this checkpoint');
    }
    return checkpoint;
}

function resultId(identity, version, eventId, index) {
    return jsonDigest([identity.targetId, checkpointTask(identity.task), version, eventId, index]);
}

function runtime({ store, owner, version, process, publish, replayLimit }) {
    async function load() {
        return checkVersion((await store.load(owner)).checkpoint, version);
    }

    async function save(previous, changes) {
        const checkpoint = { ...previous, ...changes, revision: previous.revision + 1 };
        await store.commit({ ...owner, expectedRevision: previous.revision, checkpoint });
        return checkpoint;
    }

    async function flush(checkpoint) {
        if (!checkpoint.pendingOutputs.length) { return checkpoint; }
        for (const output of checkpoint.pendingOutputs) {
            // eslint-disable-next-line no-await-in-loop -- Keep output order and verify the current session before each publication.
            await store.load(owner);
            // eslint-disable-next-line no-await-in-loop -- Keep output order and wait for its broker confirmation.
            await publish({ ...output, targetId: owner.targetId, version, generation: owner.generation });
        }
        return save(checkpoint, { pendingOutputs: [] });
    }

    async function advance(checkpoint, event) {
        const eventId = inputId.parse(event.id);
        const digest = jsonDigest(event);
        const prior = checkpoint.recentInputs.find(([key]) => { return key === eventId; });
        if (prior) {
            if (prior[1] !== digest) { throw processingError('PROCESSING_INPUT_ID_REUSED', 'Input ID was reused with a different payload'); }
            return;
        }
        const { state, outputs } = await process(checkpoint.state, event);
        const pendingOutputs = z.array(json).parse(outputs).map((value, index) => {
            return { outputId: resultId(owner, version, eventId, index), value };
        });
        const recentInputs = [...checkpoint.recentInputs, [eventId, digest]].slice(-replayLimit);
        await flush(await save(checkpoint, { state: json.parse(state), position: checkpoint.position + 1, recentInputs, pendingOutputs }));
    }

    return { load, flush, advance };
}

function lifecycle(store, owner, initial, { load, flush, advance }) {
    let started = false;
    let tail = Promise.resolve();

    function sequence(operation) {
        const current = tail.then(operation);
        tail = current.catch(() => { return undefined; });
        return current;
    }

    function requireStarted() {
        if (!started) { throw processingError('PROCESSOR_NOT_STARTED', 'The stream processor has no active session'); }
    }

    function activate() { started = true; }

    return {
        start() {
            return sequence(async () => {
                if (started) { return; }
                const { checkpoint } = await store.claim({ ...owner, checkpoint: initial });
                try {
                    await flush(checkVersion(checkpoint, initial.version));
                    activate();
                } catch (error) {
                    await Promise.resolve().then(() => { return store.release(owner); }).catch(() => { return undefined; });
                    throw error;
                }
            });
        },
        accept(input) {
            return sequence(async () => {
                requireStarted();
                await advance(await flush(await load()), json.parse(input));
            });
        },
        async renew() {
            requireStarted();
            await store.renew(owner);
        },
        stop() {
            return sequence(async () => {
                if (!started) { return; }
                started = false;
                await store.release(owner);
            });
        }
    };
}

/** Publish only durable pending outputs. An uncertain confirmation may replay the same output ID. */
export default function createStreamProcessor({ store, identity, version, initialState, process, publish, replayLimit = 1024 }) {
    if (!methods.every(name => { return typeof store?.[name] === 'function'; })
        || !identity?.task || !Number.isSafeInteger(identity.generation) || identity.generation < 1
        || typeof process !== 'function' || typeof publish !== 'function'
        || !Number.isSafeInteger(replayLimit) || replayLimit < 1 || replayLimit > 4096) {
        throw new TypeError('Invalid stream processor options');
    }
    id.parse(identity.targetId);
    id.parse(version);
    const owner = { ...identity, task: { ...identity.task } };
    const initial = { protocol: 1, version, revision: 0, position: 0, state: json.parse(initialState),
        recentInputs: [], pendingOutputs: [] };
    return lifecycle(store, owner, initial, runtime({ store, owner, version, process, publish, replayLimit }));
}
