import timelineSegment from './timelineSegment.js';

/**
 * Parses tag names from legacy and canonical timeline segments.
 *
 * @param {string|string[]|undefined} raw - persisted tags
 * @returns {Array<string>} tag names
 */
function parseTags(raw) {
    if (!raw) {
        return [];
    }
    if (Array.isArray(raw)) {
        return raw.slice();
    }
    if (typeof raw !== 'string') {
        throw new Error('segment tags must be a JSON string from timeline');
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
        throw new Error('segment tags JSON must decode to an array');
    }
    return parsed;
}

/**
 * Immutable tagged timeline segment with anchor tag checks.
 *
 * @param {object} row - segment with ISO timestamps and tags
 * @returns {object} tagged segment with segment, tags, has
 *
 * @example
 *   const item = taggedSegment({ start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T01:00:00.000Z', tags: '["ready"]' });
 *   item.has('ready');
 */
export default function taggedSegment(row) {
    const base = timelineSegment(row);
    const names = parseTags(row.tags);
    return {
        segment() {
            return base;
        },
        tags() {
            return names;
        },
        has(name) {
            return names.includes(name);
        }
    };
}
