import clickhouseConnection from '../../infrastructure/persistence/clickhouse/connection.js';
import { openPostgresPool } from '../../infrastructure/persistence/postgresPool.js';

/** Prepare an application schema and open the shared central-site connections. */
export default async function centralConnections(env, { prepare, postgresPurpose, openClickHouse = clickhouseConnection,
    openPostgres = openPostgresPool }) {
    const clickhouse = env.CLICKHOUSE_HOST || 'localhost';
    const clickhouseOptions = { username: env.CLICKHOUSE_USER, password: env.CLICKHOUSE_PASSWORD };
    await prepare?.(env, openPostgres);
    const connection = await openClickHouse(clickhouse, clickhouseOptions);
    if (!env.POSTGRES_URL) { throw new Error(`POSTGRES_URL is required for ${postgresPurpose}`); }
    return { clickhouse, clickhouseOptions, connection, pool: openPostgres(env.POSTGRES_URL) };
}
