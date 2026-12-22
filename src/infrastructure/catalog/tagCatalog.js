import { readFileSync } from 'node:fs';

/**
 * Loads hierarchical tag catalog entries from a configured JSON file.
 *
 * Uses the declared catalog when TAG_CATALOG_PATH is unset.
 *
 * @example
 *   const catalog = tagCatalog({ TAG_CATALOG_PATH: '/etc/scada/tag-catalog.json' });
 *   catalog.labels();
 *
 * @param {object} [env] - environment map, defaults to process.env
 * @param {Array<object>} [fallback] - declared catalog rows
 * @returns {object} catalog with entries(), labels(), children(parent)
 */
export default function tagCatalog(env, fallback = []) {
    const source = env || process.env;
    const path = source.TAG_CATALOG_PATH;
    const raw = path ? JSON.parse(readFileSync(path, 'utf8')) : fallback.slice();
    if (!Array.isArray(raw)) {
        throw new Error('tag catalog must be a JSON array');
    }
    const byId = Object.fromEntries(raw.map((row) => {
        return [row.id, row];
    }));
    return Object.freeze({
        /**
         * @returns {Array<object>} catalog rows
         */
        entries() {
            return raw.slice();
        },
        /**
         * @returns {object} id to label map
         */
        labels() {
            const map = {};
            raw.forEach((row) => {
                map[row.id] = row.label;
            });
            return map;
        },
        /**
         * @param {string} parent - parent id or segment name
         * @returns {Array<string>} child ids
         */
        children(parent) {
            return raw.filter((row) => {
                return row.parent === parent;
            }).map((row) => {
                return row.id;
            });
        },
        /**
         * @param {string} id - tag id
         * @returns {object|undefined} catalog row
         */
        get(id) {
            return byId[id];
        }
    });
}
