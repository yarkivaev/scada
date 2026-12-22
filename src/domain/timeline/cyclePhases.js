/**
 * Returns epoch ms for a tagged row used in phase lookup.
 *
 * @param {object} item - row with start, start_time, or startTime
 * @returns {number} epoch milliseconds
 */
function startOf(item) {
    const raw = item.start || item.start_time || item.startTime;
    if (raw instanceof Date) {
        return raw.getTime();
    }
    return new Date(raw).getTime();
}

/**
 * Normalizes stored tags to an id list.
 *
 * @param {object} item - row with tags array or JSON string
 * @returns {Array<string>} tag ids
 */
function tagList(item) {
    const raw = item.tags;
    if (Array.isArray(raw)) {
        return raw;
    }
    if (typeof raw === 'string' && raw.length > 0) {
        return JSON.parse(raw);
    }
    return [];
}

/**
 * Finds the last index matching pred, or -1.
 *
 * @param {Array<string>} tags - chronological tag ids
 * @param {function} match - predicate
 * @returns {number} last matching index
 */
function lastIndex(tags, match) {
    for (let i = tags.length - 1; i >= 0; i -= 1) {
        if (match(tags[i])) {
            return i;
        }
    }
    return -1;
}

/**
 * Finds the most recent declared phase entry after a cycle start.
 *
 * @param {Array<string>} after - tags after the last start anchor
 * @param {object} idle - idle block
 * @param {Array<object>} blocks - all phase blocks
 * @param {string} start - start anchor id
 * @returns {object} matching phase block
 */
function entered(after, idle, blocks, start) {
    const last = [...after].reverse().find((id) => {
        return blocks.some((block) => {
            return block.enter === id;
        });
    });
    if (!last) {
        return blocks.find((block) => {
            return block.enter === start;
        }) || idle;
    }
    return blocks.find((block) => {
        return block.enter === last;
    }) || idle;
}

/**
 * Resolves the open cycle phase from earlier tagged segments.
 *
 * @param {Array<object>} others - earlier rows
 * @param {object} anchors - start and stops
 * @param {Array<object>} blocks - phase blocks
 * @returns {object} current phase block
 */
function phaseOf(others, anchors, blocks) {
    const idle = blocks.find((block) => {
        return !block.enter;
    }) || { allow: [] };
    const tags = others.slice().sort((left, right) => {
        return startOf(left) - startOf(right);
    }).flatMap(tagList);
    const lastStop = lastIndex(tags, (id) => {
        return anchors.stops.includes(id);
    });
    const lastStart = lastIndex(tags, (id) => {
        return id === anchors.start;
    });
    if (lastStart < 0 || lastStart < lastStop) {
        return idle;
    }
    return entered(tags.slice(lastStart + 1), idle, blocks, anchors.start);
}

/**
 * Allow list of one phase block.
 *
 * @param {Array<string>} flat - tag ids in display order
 * @param {object} block - phase block
 * @returns {Array<string>} allowed tag ids
 */
function allowOf(flat, block) {
    const allowed = new Set((block || { allow: [] }).allow);
    return flat.filter((id) => {
        return allowed.has(id);
    });
}

/**
 * Allow list for a phase id returned by the database.
 *
 * @param {Array<string>} flat - tag ids in display order
 * @param {Array<object>} blocks - phase blocks
 * @param {string} key - phase id
 * @returns {Array<string>} allowed tag ids
 */
function paintOf(flat, blocks, key) {
    const named = blocks.find((item) => {
        return item.enter === key;
    });
    const idle = blocks.find((item) => {
        return !item.enter;
    });
    return allowOf(flat, named || idle);
}

/**
 * Phase id at one instant, for tests and fakes.
 *
 * @param {object} anchors - start id and stop ids
 * @param {Array<object>} blocks - phase blocks
 * @param {Array<object>} rows - earlier rows plus the window
 * @param {Date|string|number} at - instant
 * @returns {string} phase id
 */
function keyOf(anchors, blocks, rows, at) {
    const moment = at instanceof Date ? at.getTime() : new Date(at).getTime();
    const others = rows.filter((item) => {
        return startOf(item) < moment;
    });
    return phaseOf(others, anchors, blocks).enter || 'idle';
}

/**
 * Resolve cycle phase and allowed tags from declared anchors and phase blocks.
 *
 * @param {object} config - ordered display tags, anchors and phase blocks
 * @returns {object} options, accept, narrow, paint, key
 *
 * @example
 *   cyclePhases(config).options([])
 */
export default function cyclePhases(config) {
    const { flat, anchors, blocks } = config;
    function options(others) {
        return allowOf(flat, phaseOf(others, anchors, blocks));
    }
    return {
        enters: blocks.flatMap((block) => {
            return block.enter ? [block.enter] : [];
        }),
        options,
        paint(key) {
            return paintOf(flat, blocks, key);
        },
        key(rows, at) {
            return keyOf(anchors, blocks, rows, at);
        },
        accept(others, standing, tags) {
            const ok = new Set([...options(others), ...standing]);
            return tags.every((id) => {
                return ok.has(id);
            });
        },
        narrow(row, all) {
            if (row.name !== 'off') {
                return row;
            }
            const own = startOf(row);
            const others = all.filter((item) => {
                return startOf(item) < own;
            });
            return { ...row, options: options(others) };
        }
    };
}
