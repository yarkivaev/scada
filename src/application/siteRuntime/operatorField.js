function notFound(id) {
    const error = new Error(`operator '${id}' not found`);
    error.routeCode = 'NOT_FOUND';
    error.routeStatus = 404;
    return error;
}

async function enrich(rows, store, field) {
    if (!store) {
        return rows.map((row) => { return { ...row, [field]: row[field] ?? '' }; });
    }
    const values = await store.getMap(rows.map(({ id }) => { return id; }));
    return rows.map((row) => {
        const value = values.get(Number(row.id));
        return { ...row, [field]: value === undefined ? '' : value };
    });
}

async function assign(base, store, field, id, value) {
    const found = (await base.list()).find((row) => { return Number(row.id) === Number(id); });
    if (!found) { throw notFound(id); }
    if (value === '') { await store.remove(found.id); }
    else { await store.put(found.id, value); }
    return { ...found, [field]: value };
}

/** Enrich operator identities with a separately persisted or remotely owned field. */
export default function operatorField(base, { field, onCreate, onUpdate, store }) {
    return Object.freeze({
        async list() { return enrich(await base.list(), store, field); },
        async create(fields) {
            const value = onCreate(fields[field]);
            const created = await base.create(fields);
            if (store) { await store.put(created.id, value); }
            return { ...created, [field]: store || created[field] === undefined ? value : created[field] };
        },
        async update(id, fields) {
            const value = onUpdate(fields[field]);
            if (typeof base.update === 'function') {
                const updated = await base.update(id, { [field]: value });
                return { ...updated, [field]: updated[field] === undefined ? value : updated[field] };
            }
            if (!store) { throw notFound(id); }
            return assign(base, store, field, id, value);
        },
        enabled() { return base.enabled(); },
        permit(flag) { return base.permit(flag); }
    });
}
