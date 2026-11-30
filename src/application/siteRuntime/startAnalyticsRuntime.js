import clickhouseConnection from '../../infrastructure/persistence/clickhouse/connection.js';
import pgOperations from '../../infrastructure/persistence/pg/operations.js';
import { openPostgresPool } from '../../infrastructure/persistence/postgresPool.js';
import analyticsMcpPort from '../mcp/analyticsMcpPort.js';
import { clickhousePort, cursorPort, postgresPort } from '../mcp/metricQueryPorts.js';
import parseBearerTokens from '../mcp/parseBearerTokens.js';
import plantReadPorts from '../mcp/plantReadPorts.js';

function analyticsPorts(plant, connection, pool, standby) {
    return plantReadPorts(plant, {
        cursor: cursorPort(pool, plant), queryClickhouse: clickhousePort(connection),
        ...(standby && { queryPostgres: postgresPort(standby) })
    });
}

/** Start the common analytics transport with an application-owned catalog and user-facing tools. */
export default async function startAnalyticsRuntime(env, { createPlant, createApp,
    openPostgres = openPostgresPool, openClickHouse = clickhouseConnection,
    journal = (line) => { process.stdout.write(line); }
}) {
    const host = env.CLICKHOUSE_HOST || 'localhost';
    const clickhouse = { password: env.CLICKHOUSE_PASSWORD, username: env.CLICKHOUSE_USER };
    const standbyUrl = env.POSTGRES_STANDBY_URL;
    const plantUrl = env.POSTGRES_URL || standbyUrl;
    const pool = plantUrl ? openPostgres(plantUrl) : undefined;
    const standby = standbyUrl ? openPostgres(standbyUrl) : undefined;
    const connection = await openClickHouse(host, clickhouse);
    const plant = await createPlant(host, { ...clickhouse, connectionString: plantUrl,
        operations: pool ? pgOperations(pool) : undefined });
    const app = createApp({ journal, plant, ports: analyticsPorts(plant, connection, pool, standby),
        tokens: parseBearerTokens(env.ANALYTICS_MCP_TOKEN) });
    return app.listen(analyticsMcpPort(env), '0.0.0.0');
}
