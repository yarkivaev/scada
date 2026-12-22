function identifier(name) {
    if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]*$/u.test(name)) {
        throw new TypeError('Invalid PostgreSQL identifier');
    }
    return name;
}

function relation(schema, table) {
    return `${identifier(schema)}.${identifier(table)}`;
}

/** Store one installation-specific field without extending shared operator identities. */
export default function operatorFieldStore(pool, { schema, table, key = 'operator_id', field }) {
    const name = relation(schema, table);
    const id = identifier(key);
    const column = identifier(field);
    async function put(operator, value) {
        await pool.query(`INSERT INTO ${name} (${id}, ${column}) VALUES ($1, $2)
            ON CONFLICT (${id}) DO UPDATE SET ${column} = EXCLUDED.${column}`, [operator, value]);
    }
    return Object.freeze({
        put,
        update: put,
        async remove(operator) { await pool.query(`DELETE FROM ${name} WHERE ${id} = $1`, [operator]); },
        async getMap(ids) {
            if (!ids.length) { return new Map(); }
            const result = await pool.query(`SELECT ${id}, ${column} FROM ${name} WHERE ${id} = ANY($1::bigint[])`, [ids]);
            return new Map(result.rows.map((row) => { return [Number(row[id]), row[column]]; }));
        }
    });
}

function normalized(value) { return value.replace(/\s+/gu, ''); }

/** Verify declaration shape and runtime SELECT access without reading business records. */
export async function verifyPostgresRelation(pool, { schema, table, columns, constraints }) {
    const name = relation(schema, table);
    const actualColumns = await pool.query(`SELECT attname, atttypid::regtype::text AS type, attnotnull
        FROM pg_attribute WHERE attrelid = '${name}'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`);
    if (JSON.stringify(actualColumns.rows) !== JSON.stringify(columns)) { throw new Error(`Incompatible ${table} columns`); }
    const actualConstraints = await pool.query(`SELECT pg_get_constraintdef(oid) AS definition, convalidated
        FROM pg_constraint WHERE conrelid = '${name}'::regclass`);
    const definitions = new Set(actualConstraints.rows.filter(({ convalidated: validated }) => { return validated; })
        .map(({ definition }) => { return normalized(definition); }));
    if (actualConstraints.rows.length !== constraints.length ||
        constraints.some((definition) => { return !definitions.has(normalized(definition)); })) {
        throw new Error(`Incompatible ${table} constraints`);
    }
    await pool.query(`SELECT ${columns.map(({ attname }) => { return identifier(attname); }).join(', ')} FROM ${name} LIMIT 0`);
}
