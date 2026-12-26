import { validateDatabase } from './database.js';
import { ensure, hash } from './guards.js';

async function prepare(client, plan, lock) {
    await client.query("SET LOCAL search_path = pg_catalog, public; SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '30s'");
    const { rows: [row] } = await client.query(`SELECT system_identifier::text AS id, current_database() AS db,
        pg_try_advisory_xact_lock(hashtext($1::text)) AS locked FROM pg_control_system()`, [lock]);
    ensure(row.db === 'scada' && row.id === plan.systemIdentifier, 'Database identity mismatch');
    ensure(row.locked, 'Database lock unavailable');
    await client.query('CREATE TABLE IF NOT EXISTS public.fleet_schema_migrations (id text PRIMARY KEY, digest text NOT NULL)');
    const result = await client.query('SELECT digest FROM public.fleet_schema_migrations WHERE id=$1', [plan.id]);
    const digest = hash({ steps: plan.steps, system: plan.systemIdentifier });
    ensure(!result.rowCount || result.rows[0].digest === digest, 'Migration conflict');
    return result.rowCount ? null : digest;
}

async function execute(client, row, applying) {
    const create = row.op === 'createTable';
    const column = create ? row.primaryKey : row.column;
    if (applying) {
        await client.query(create ? `CREATE TABLE public."${row.table}" ("${column}" bigint PRIMARY KEY)` :
            `ALTER TABLE ONLY public."${row.table}" ADD COLUMN "${column}" ${row.type}`);
    }
    const { rows: [live] } = await client.query(`SELECT format_type(a.atttypid,a.atttypmod) AS type,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary AND i.indnatts=1 AND i.indkey[0]=a.attnum) AS pk
        FROM pg_class c JOIN pg_attribute a ON c.oid=a.attrelid
        WHERE c.relnamespace='public'::regnamespace AND c.relname=$1 AND c.relkind='r' AND a.attname=$2 AND NOT a.attisdropped`,
    [row.table, column]);
    ensure(live && (create ? live.pk && live.type === 'bigint' : live.type === row.type), 'Schema drift');
}

export async function migrate(client, plan, lock = 'scada.fleet.schema') {
    validateDatabase(plan);
    await client.query('BEGIN');
    try {
        const digest = await prepare(client, plan, lock);
        for (const row of plan.steps) {
            // eslint-disable-next-line no-await-in-loop -- each DDL statement may depend on the previous one
            await execute(client, row, digest);
        }
        if (digest) { await client.query('INSERT INTO public.fleet_schema_migrations (id,digest) VALUES ($1,$2)', [plan.id, digest]); }
        await client.query('COMMIT');
        return digest ? 'applied' : 'verified';
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    }
}
