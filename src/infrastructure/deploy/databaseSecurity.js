function secretName(value) {
    return typeof value === 'string' && value.length <= 253 && !/[^a-z0-9.-]/u.test(value)
        && value.split('.').every((label) => { return label.length <= 63 && /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u.test(label); });
}

/** Only public Secret references belong in database deployment policy. */
export function databaseSecurity(security) {
    const database = security?.database;
    if (database === undefined) { return undefined; }
    if (!database || typeof database !== 'object' || Array.isArray(database)
        || Object.keys(database).some((key) => { return !['migrationsMode','runtimeSecret','runtimeKey'].includes(key); })
        || database.migrationsMode !== 'verify'
        || !secretName(database.runtimeSecret)) { throw new TypeError('Database security requires verify mode and a named runtime Secret'); }
    const runtimeKey = database.runtimeKey === undefined ? 'url' : database.runtimeKey;
    if (typeof runtimeKey !== 'string' || !runtimeKey || runtimeKey.length > 253 || /[^-._a-zA-Z0-9]/u.test(runtimeKey)
        || ['postgres_admin_url','adminurl'].includes(runtimeKey.toLowerCase())) { throw new TypeError('Database runtime key must name a restricted connection URL'); }
    return {migrationsMode:database.migrationsMode,runtimeSecret:database.runtimeSecret,runtimeKey};
}

export function databaseEnvironment(environment, security, apiSecret) {
    const database = databaseSecurity(security);
    if (!database) { return environment; }
    if (database.runtimeSecret === apiSecret && database.runtimeKey !== 'POSTGRES_URL') {
        throw new TypeError('Database runtime reference in the application Secret must use POSTGRES_URL');
    }
    const result = {...environment,SUPERVISOR_MIGRATIONS:'verify',POSTGRES_URL:{valueFrom:{secretKeyRef:{
        name:database.runtimeSecret,key:database.runtimeKey}}}};
    delete result.POSTGRES_ADMIN_URL;
    return result;
}

export function databaseValues(postgres, security) {
    const database = databaseSecurity(security);
    if (!database) { return postgres; }
    if (database.runtimeSecret === postgres.secret || database.runtimeKey !== 'url') {
        throw new TypeError('Database chart runtime Secret must be distinct from bootstrap and use the url key');
    }
    return {...postgres,runtimeSecret:database.runtimeSecret,migrationsMode:'verify'};
}
