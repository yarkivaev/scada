/**
 * Reads tag ids from a persisted segment row.
 *
 * @param {object} row - row with tags array or JSON string
 * @returns {Array<string>} tag ids
 */
function tagList(row) {
    const raw = row.tags;
    if (Array.isArray(raw)) {
        return raw;
    }
    if (typeof raw === 'string' && raw.length > 0) {
        return JSON.parse(raw);
    }
    return [];
}

/**
 * Whether a row carries a cycle start or stop anchor.
 *
 * @param {object} row - persisted segment
 * @param {object} anchors - start and stops
 * @returns {boolean} true when the row resets the cycle
 */
function resets(row, anchors) {
    return tagList(row).some((id) => {
        return id === anchors.start || anchors.stops.includes(id);
    });
}

/**
 * Copies rows until a cycle reset, inclusive.
 *
 * @param {Array<object>} rows - newest-first page
 * @param {object} anchors - start and stops
 * @param {Array<object>} collected - accumulator
 * @returns {boolean} true when a reset was included
 */
function take(rows, anchors, collected) {
    for (let i = 0; i < rows.length; i += 1) {
        collected.push(rows[i]);
        if (resets(rows[i], anchors)) {
            return true;
        }
    }
    return false;
}

/**
 * Reads one index page and continues while the reset is still older.
 *
 * @param {object} pool - pg pool
 * @param {string} machineId - machine id
 * @param {Date} bound - exclusive start bound
 * @param {object} anchors - start and stops
 * @param {Array<object>} collected - newest-first accumulator
 * @returns {Promise<Array<object>>} newest-first rows through the reset
 */
async function page(pool, machineId, bound, anchors, collected) {
    const size = 200;
    const result = await pool.query(
        `SELECT name, start_time, tags
         FROM segments
         WHERE machine = $1 AND kind = 'phase' AND start_time < $2
         ORDER BY start_time DESC
         LIMIT $3`,
        [machineId, bound, size]
    );
    const found = take(result.rows, anchors, collected);
    const oldest = result.rows[result.rows.length - 1];
    const next = oldest ? new Date(oldest.start_time) : bound;
    if (found || result.rows.length < size || next.getTime() >= bound.getTime()) {
        return collected;
    }
    return page(pool, machineId, next, anchors, collected);
}

/**
 * Loads earlier off-segment tags until the last cycle start or stop.
 * Pages through the (machine, kind, start_time) index so a long history
 * does not enter the site process in one result.
 *
 * @param {object} pool - pg pool
 * @param {string} machineId - machine id
 * @param {Date|number|string} before - exclusive start bound
 * @param {object} anchors - start and stops
 * @returns {Promise<Array<object>>} chronological prior rows
 *
 * @example
 *   await cyclePrior(pool, 'meter-a', start, anchors)
 */
export default async function cyclePrior(pool, machineId, before, anchors) {
    const collected = [];
    await page(pool, machineId, new Date(before), anchors, collected);
    return collected.reverse();
}
