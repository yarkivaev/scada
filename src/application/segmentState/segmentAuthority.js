import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import segmentChanges from './segmentChanges.js';
import segmentCommand, { commandError } from './segmentCommand.js';
import { checkMarkupBase, independentMarkup } from './segmentMarkupEdits.js';
import { canAdvanceStreamRecovery, canReplaceStreamRules } from './streamRecoveryCheckpoint.js';

const commitAttempts = 3;
const auditedRefusals = new Set([
    'ANNOTATION_FIELD_CHANGED', 'ANNOTATION_INTERVAL_CHANGED', 'ANNOTATION_TARGET_CHANGED', 'INVALID_ANNOTATION',
    'INVALID_REVISION', 'MARKUP_CONFLICT', 'MARKUP_FIELD_CAPACITY', 'STALE_DEPENDENCY', 'STALE_ENTITY', 'STALE_TARGET'
]);

function replay(receipt, fingerprint) {
    if (receipt.fingerprint !== fingerprint) {
        throw commandError('COMMAND_ID_REUSED', 'Command ID was already used for different content');
    }
    if (receipt.refusal) { throw commandError(receipt.refusal.code, receipt.refusal.message); }
    return receipt.result;
}

function nextCommit(command, view, processing) {
    const { targetId, commandId, checkpoint } = command;
    if (view.dependencies.some(({ expected, position }) => { return expected !== position; })) {
        throw commandError('STALE_DEPENDENCY', 'An input target changed after the command was calculated');
    }
    const advance = command.previousRulesVersion === undefined
        ? canAdvanceStreamRecovery(view.head.checkpoint, checkpoint)
        : processing && !command.segments.length && !command.retire.length && !command.markup.length && !command.sourceRevisions.length
            && canReplaceStreamRules(view.head.checkpoint, checkpoint, command.previousRulesVersion);
    if (!advance) {
        throw commandError('INVALID_STREAM_RECOVERY_TRANSITION', 'The Stream recovery would discard or rewind its saved position');
    }
    const { segments, markup, segmentIds, markupFields } = segmentChanges(command, view);
    const position = view.head.revision + 1;
    const head = { revision: position, checkpoint: checkpoint === undefined ? view.head.checkpoint : checkpoint };
    const result = { position, segmentIds, annotationIds: markup.map(row => { return row.annotationId; }) };
    return { head, result, markupFields, event: { position, targetId, commandId, segments, markup } };
}

async function decide(command, view, readChange, processing) {
    try {
        await checkMarkupBase(command, view.head.revision, readChange);
        return nextCommit(command, view, processing);
    } catch (error) {
        if (!independentMarkup(command) || !auditedRefusals.has(error.code)) { throw error; }
        return { refusal: { code: error.code, message: error.message, request: command, targetRevision: view.head.revision } };
    }
}

async function applyDecision(store, command, tokens, view, fingerprint) {
    const { refusal, ...change } = await decide(command, view, store.readChange, tokens.processing);
    const receipt = refusal ? { fingerprint, refusal } : { fingerprint, result: change.result };
    const transaction = { command, tokens, view, ...change, receipt };
    const saved = refusal ? await store.refuse(transaction) : await store.commit(transaction);
    return saved ? receipt : null;
}

export default function segmentAuthority(store) {
    async function commitAtHead(command, tokens, fingerprint, attempt) {
        const { targetId, commandId } = command;
        const view = await store.readForCommit(command);
        if (view.receipt) { return replay(view.receipt, fingerprint); }
        const saved = await applyDecision(store, command, tokens, view, fingerprint);
        if (saved) { return replay(saved, fingerprint); }
        const prior = await store.readReceipt(targetId, commandId);
        if (prior) { return replay(prior, fingerprint); }
        if (attempt < commitAttempts && independentMarkup(command)) {
            return commitAtHead(command, tokens, fingerprint, attempt + 1);
        }
        throw commandError('CONFLICT', 'Target revision or leadership changed before commit');
    }

    return {
        readTarget: store.readTarget,
        readSegment: store.readSegment,
        readChange: store.readChange,
        async readReceipt(targetId, commandId) {
            const receipt = await store.readReceipt(targetId, commandId);
            return receipt?.refusal ? null : receipt;
        },
        async readMarkupRefusal(targetId, commandId) {
            const receipt = await store.readReceipt(targetId, commandId);
            return receipt?.refusal ?? null;
        },
        async commit(value, tokens = {}) {
            const command = segmentCommand(value);
            if (command.segments.some(row => { return row.importId; }) &&
                (tokens.allowImport !== true || store.indexed !== true)) {
                throw commandError('IMPORT_NOT_ALLOWED','An indexed import writer is required');
            }
            if (command.markup.length && !tokens.markup) {
                throw commandError('MARKUP_LEADER_REQUIRED', 'The edge markup leader must authorize this command');
            }
            const result = await commitAtHead(command, tokens, jsonDigest(command), 1);
            return result;
        }
    };
}
