import { commandError } from './segmentCommand.js';

/** A single pass over a prepared route. publish must await persistent broker confirmation. */
export default function relaySegmentJournal({ readTarget, publishedPosition, readChange, advancePublished, publish }) {
    return async function relay(targetId, limit = 32) {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) { throw new TypeError('Invalid journal relay batch limit'); }
        const [head, cursor] = await Promise.all([readTarget(targetId), publishedPosition(targetId)]);
        const end = Math.min(head.revision, cursor + limit);
        for (let position = cursor + 1; position <= end; position += 1) {
            // Each publish follows confirmation of the preceding position.
            // eslint-disable-next-line no-await-in-loop
            const event = await readChange(targetId, position);
            if (event?.targetId !== targetId || event.position !== position) {
                throw commandError('JOURNAL_GAP', 'Committed segment journal position is unavailable');
            }
            // eslint-disable-next-line no-await-in-loop
            await publish(event);
            // eslint-disable-next-line no-await-in-loop
            if (!await advancePublished(targetId, position)) { return publishedPosition(targetId); }
        }
        return Math.max(end, cursor);
    };
}
