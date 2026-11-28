import { fileURLToPath } from 'node:url';
import migrate, { verifyMigrations } from '../../infrastructure/ingest/db/migrate.js';

const sharedMigrations = fileURLToPath(new URL('../../../db/migrations', import.meta.url));

/** Apply shared schema and optional installation-owned migrations in order. */
export async function migrateSiteDatabase(pool, profile, { directory, shared = true } = {}) {
    if (shared) { await migrate(pool, sharedMigrations, profile); }
    if (directory) { await migrate(pool, directory, profile); }
}

/** Choose administrative migration or restricted preflight before starting application routes. */
export async function prepareSiteDatabase(env, poolFactory, { profile, directory, verify, label }) {
    const mode = env.SUPERVISOR_MIGRATIONS ?? 'apply';
    if (!['apply', 'verify'].includes(mode)) { throw new Error('SUPERVISOR_MIGRATIONS must be apply or verify'); }
    const variable = mode === 'verify' ? 'POSTGRES_URL' : 'POSTGRES_ADMIN_URL';
    if (!env[variable]) { throw new Error(`${variable} is required for ${label} migrations`); }
    const pool = poolFactory(env[variable]);
    try {
        if (mode === 'verify') {
            await verifyMigrations(pool, directory, profile);
            await verify?.(pool);
        } else {
            await migrate(pool, directory, profile);
        }
    } finally { await pool.end(); }
}
