/**
 * Sorts timeline rows by start time ascending.
 *
 * @param {object} leftRow - left timeline row
 * @param {object} rightRow - right timeline row
 * @returns {number} sort order
 */
function sortByStartTime(leftRow, rightRow) {
    return leftRow.start_time.getTime() - rightRow.start_time.getTime();
}

/**
 * Merges timeline rows by start time without duplicates.
 *
 * @param {Array<object>} left - first timeline row batch
 * @param {Array<object>} right - second timeline row batch
 * @returns {Array<object>} sorted unique rows
 */
function mergeSegmentRows(left, right) {
    const seen = new Set();
    const merged = [];
    const all = left.concat(right);
    all.sort(sortByStartTime);
    for (let index = 0; index < all.length; index += 1) {
        const row = all[index];
        const key = row.start_time.toISOString();
        if (!seen.has(key)) {
            seen.add(key);
            merged.push(row);
        }
    }
    return merged;
}

/**
 * Loads timeline rows needed to derive cycles intersecting a query window.
 *
 * @param {object} timeline - machine timeline with list method
 * @param {object} range - query window with from and to Date values
 * @returns {Promise<Array<object>>} rows spanning cycle anchors before from
 *
 * @example
 *   const rows = await cycleTimelineFetch(machine.timeline, { from, to });
 */
export default async function cycleTimelineFetch(timeline, range, lookbackMs) {
    const lookbackFrom = new Date(range.from.getTime() - lookbackMs);
    const beforeRows = await timeline.list({
        from: lookbackFrom.toISOString(),
        to: range.from.toISOString()
    });
    const windowRows = await timeline.list({
        from: range.from.toISOString(),
        to: range.to.toISOString()
    });
    return mergeSegmentRows(beforeRows, windowRows);
}
