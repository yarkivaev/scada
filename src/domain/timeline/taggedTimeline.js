import taggedSegment from './taggedSegment.js';

/**
 * Sorts tagged segments by start time ascending.
 *
 * @param {object} left - left tagged segment
 * @param {object} right - right tagged segment
 * @returns {number} sort order
 */
function sortByStart(left, right) {
    return left.segment().startMs() - right.segment().startMs();
}

/**
 * Sorts anchor start times ascending.
 *
 * @param {number} left - left start time
 * @param {number} right - right start time
 * @returns {number} sort order
 */
function sortStarts(left, right) {
    return left - right;
}

/**
 * Ordered collection of tagged segments for anchor-based derivation.
 *
 * @param {Array<object>} rows - raw timeline segments
 * @returns {object} timeline with anchorStarts, firstAtOrAfter, operationStarts
 *
 * @example
 *   const timeline = taggedTimeline([{ start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T01:00:00.000Z', tags: '["inspection"]' }]);
 *   timeline.anchorStarts('inspection', -1, Number.MAX_SAFE_INTEGER);
 */
export default function taggedTimeline(rows) {
    const items = [];
    const source = rows || [];
    for (let index = 0; index < source.length; index += 1) {
        items.push(taggedSegment(source[index]));
    }
    items.sort(sortByStart);
    return {
        /**
         * Returns sorted anchor start times inside half-open bounds.
         *
         * @param {string} tag - anchor tag name
         * @param {number} after - exclusive lower bound in epoch ms
         * @param {number} before - exclusive upper bound in epoch ms
         * @returns {Array<number>} anchor start times in epoch ms
         */
        anchorStarts(tag, after, before) {
            const times = [];
            for (let index = 0; index < items.length; index += 1) {
                const item = items[index];
                if (item.has(tag)) {
                    const start = item.segment().startMs();
                    if (start > after && start < before) {
                        times.push(start);
                    }
                }
            }
            times.sort(sortStarts);
            return times;
        },
        /**
         * Returns first start time at or after bound.
         *
         * @param {Array<number>} starts - sorted start times in epoch ms
         * @param {number} bound - inclusive lower bound in epoch ms
         * @returns {number|undefined} first matching start time
         */
        firstAtOrAfter(starts, bound) {
            for (let index = 0; index < starts.length; index += 1) {
                if (starts[index] >= bound) {
                    return starts[index];
                }
            }
            return undefined;
        },
        /**
         * Returns ISO start timestamps for segments intersecting a cycle window.
         *
         * @param {number} cycleStart - inclusive cycle start in epoch ms
         * @param {number} cycleEnd - exclusive cycle end in epoch ms
         * @returns {Array<string>} segment start ISO timestamps
         */
        operationStarts(cycleStart, cycleEnd) {
            const starts = [];
            for (let index = 0; index < items.length; index += 1) {
                const item = items[index];
                if (item.segment().intersects(cycleStart, cycleEnd)) {
                    starts.push(new Date(item.segment().startMs()).toISOString());
                }
            }
            return starts;
        }
    };
}
