import { execFileSync } from 'node:child_process';
import executeKubeSeed from './executeKubeSeed.js';
import deploymentTemplate from './deploymentTemplate.js';

function transfer({ table, columns, where, identity, exportQuery }, lock) {
    const names = columns.join(',');
    const exportSql = exportQuery ?? `COPY (SELECT ${names} FROM ${table} WHERE ${where}) TO STDOUT WITH CSV`;
    const imported = columns.map((name) => { return `s.${name}`; }).join(',');
    return { table, export: exportSql, import: [
        `SELECT pg_advisory_xact_lock(hashtextextended('${lock}',0))`,
        `CREATE TEMP TABLE seed_rows (LIKE ${table}) ON COMMIT DROP`,
        `COPY seed_rows (${names}) FROM STDIN WITH CSV`,
        `INSERT INTO ${table} (${names}) SELECT DISTINCT ${imported} FROM seed_rows s WHERE ${where} AND NOT EXISTS (SELECT 1 FROM ${table} d WHERE ${identity}) ON CONFLICT DO NOTHING`
    ].join(';\n') };
}

function validateSeed(source, target, hours, maximumHours) {
    if (!Number.isInteger(hours) || hours < 1 || hours > maximumHours) { throw new Error(`Seed hours must be 1..${maximumHours}`); }
    if (!/^[a-zA-Z0-9_.-]+$/u.test(source) || source === target) { throw new Error('Separate exact central context required'); }
}

function seedTasks(tables, policy) {
    const sql = policy.postgres;
    return tables.map((table) => {
        const { pod, command } = policy.readers[table.table] ?? policy.readers.default;
        const statements = table.import.split(';\n').flatMap((statement) => { return ['-c', statement]; });
        return { name: table.table, read: [pod, ...command, table.export],
            write: [policy.destinationPod, ...sql, '--single-transaction', ...statements] };
    });
}

/** Prepare and run a bounded read-only export and an idempotent history import. */
export default function configuredHistorySeed(policy, resolve) {
    function plan(target, { hours = policy.defaultHours, centralContext = policy.sourceContext, document } = {}) {
        const placement = resolve(target, document);
        if (!placement.deploymentEnabled) { throw new Error('Target deployment is disabled'); }
        validateSeed(centralContext, target, hours, policy.maximumHours);
        const specs = deploymentTemplate(policy.tables, { ...placement, hours });
        const tables = specs.map((table) => { return transfer(table, policy.lock); });
        return { target, nodeAddress: placement.nodeAddress, machine: placement.machine, centralContext, hours, tables };
    }
    function run(target, action = 'plan', options = {}, execute = execFileSync) {
        const desired = plan(target, options);
        if (action === 'plan') { return desired; }
        if (action !== 'apply') { throw new Error('Seed action must be plan or apply'); }
        const tables = executeKubeSeed({
            source: { context: desired.centralContext, namespace: policy.sourceNamespace },
            destination: { context: target, namespace: policy.destinationNamespace, nodeAddress: desired.nodeAddress },
            allowedPods: policy.allowedPods, transfers: seedTasks(desired.tables, policy)
        }, execute);
        return { target, machine: desired.machine, tables };
    }
    return { plan, run };
}
