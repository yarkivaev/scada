function identifier(name) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(name)) { throw new TypeError('Invalid PostgreSQL identifier'); }
    return /^[a-z_][a-z0-9_]*$/u.test(name) ? name : `"${name}"`;
}

/** Query a configured PostgreSQL relation by timestamp and a stable tie-break value. */
export default function orderedRows(pool, { relation, group, timestamp, tieBreak }) {
    const table = relation.split('.').map(identifier).join('.');
    const object = identifier(group);
    const at = identifier(timestamp);
    const id = identifier(tieBreak);
    const select = `SELECT * FROM ${table} WHERE ${object} = $1`;
    const order = `ORDER BY ${at}, ${id}`;

    async function fetch(value, cursor, limit) {
        const values = [value];
        let filter = '';
        if (cursor.kind === 'cursor') {
            values.push(cursor.at.toISOString());
            filter = ` AND ${at} > $2`;
            if (cursor.id !== undefined) {
                values.push(cursor.id);
                filter = ` AND (${at}, ${id}) > ($2, $3)`;
            }
        }
        values.push(limit);
        return (await pool.query(`${select}${filter} ${order} LIMIT $${values.length}`, values)).rows;
    }

    return fetch;
}
