import pg from 'pg';
import amqp from 'amqplib';
import {createClient} from '@clickhouse/client';
import replay from './telemetryReplay.js';
import amqpSink from '../../streams/amqpSink.js';

function required(env, name) {
    const value = env[name];
    if (!value) { throw new Error(`${name} is required`); }
    return value;
}
function bound(env, name, fallback) {
    return env[name] || fallback;
}
async function* pages(pool, from, to, size) {
    const client = await pool.connect();
    let committed = false;
    try {
        await client.query('BEGIN READ ONLY');
        await client.query(
            "DECLARE telemetry_replay NO SCROLL CURSOR FOR SELECT topic,to_char(ts AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS ts,value FROM metrics WHERE ts >= $1::timestamptz AND ts < $2::timestamptz ORDER BY topic,ts,float8send(value)",
            [from, to]
        );
        let batch;
        do {
            // eslint-disable-next-line no-await-in-loop
            batch = await client.query(`FETCH FORWARD ${size} FROM telemetry_replay`);
            if (batch.rows.length > 0) {
                yield batch.rows;
            }
        } while (batch.rows.length !== 0);
        await client.query('COMMIT');
        committed = true;
    } finally {
        const error = committed ? undefined : await client.query('ROLLBACK').then(() => {return undefined}, (failure) => {return failure});
        client.release(error);
    }
}
async function pull(client, from, to, size, offset) {
    const result = await client.query({
        query: `SELECT stored.topic,formatDateTime(stored.ts,'%F %T.%f','UTC') AS ts,stored.value
            FROM scada.metrics AS stored
            WHERE stored.ts >= parseDateTime64BestEffort({from:String},6,'UTC')
              AND stored.ts < parseDateTime64BestEffort({to:String},6,'UTC')
            ORDER BY stored.topic,stored.ts,stored.value LIMIT {size:UInt32} OFFSET {offset:UInt32}`,
        'query_params': {from, to, size, offset},
        format: 'JSONEachRow'
    });
    return result.json();
}
async function* clickhousePages(env, from, to, size) {
    const client = createClient({
        url: env.CLICKHOUSE_URL,
        username: bound(env, 'CLICKHOUSE_USER', 'default'),
        password: env.CLICKHOUSE_PASSWORD || '',
        'request_timeout': 120000
    });
    try {
        let offset = 0;
        let rows;
        do {
            // eslint-disable-next-line no-await-in-loop
            rows = await pull(client, from, to, size, offset);
            if (rows.length > 0) {
                yield rows;
            }
            offset += rows.length;
        } while (rows.length !== 0);
    } finally {
        await client.close();
    }
}
async function publish(channel, row) {
    const message = replay(row);
    await new Promise((resolve, reject) => {
        channel.publish(message.exchange, message.routingKey, Buffer.from(message.payload), {
            persistent: true,
            contentType: 'application/json'
        }, (error) => { if (error) { reject(error); } else { resolve(); } });
    });
}
async function* load(env, from, to, size) {
    if (env.CLICKHOUSE_URL) {
        yield* clickhousePages(env, from, to, size);
        return;
    }
    const pool = new pg.Pool({connectionString: required(env, 'POSTGRES_URL'), max: 1});
    try {
        yield* pages(pool, from, to, size);
    } finally {
        await pool.end();
    }
}
function replayWindow(env) {
    const now = Date.now();
    const from = env.SOURCE_FROM || new Date(now - Number(bound(env, 'LOOKBACK_MS', '28800000'))).toISOString();
    const to = env.SOURCE_TO || new Date(now).toISOString();
    const size = Number(bound(env, 'SOURCE_PAGE_SIZE', '2000'));
    if (!Number.isSafeInteger(size) || size < 1 || size > 100000) {
        throw new RangeError('Invalid telemetry replay page size');
    }
    return { from, to, size };
}

function scopedReplaySettings(env) {
    if (env.SOURCE_TOPICS === undefined && env.REPLAY_EXCHANGE === undefined) { return undefined; }
    const source = required(env, 'CLICKHOUSE_URL');
    const topics = JSON.parse(required(env, 'SOURCE_TOPICS'));
    const exchange = required(env, 'REPLAY_EXCHANGE');
    const from = required(env, 'SOURCE_FROM');
    const to = required(env, 'SOURCE_TO');
    if (!Array.isArray(topics) || !topics.length || new Set(topics).size !== topics.length
        || topics.some((topic) => { return typeof topic !== 'string' || !/^[^.*#\s/]+(?:\/[^.*#\s/]+)+$/u.test(topic); })) {
        throw new TypeError('Scoped telemetry replay requires distinct exact MQTT topics');
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(exchange) || exchange === 'scada.telemetry') {
        throw new TypeError('Scoped telemetry replay requires a dedicated exchange');
    }
    if (![from, to].every((value) => { return value.endsWith('Z') && Number.isFinite(Date.parse(value)); })
        || Date.parse(to) <= Date.parse(from)) {
        throw new RangeError('Scoped telemetry replay requires an increasing UTC interval');
    }
    return { source, topics, exchange, from, to };
}

async function scopedPage(client, scope, position, size) {
    const continuation = position ? 'AND (topic, ts) > ({lastTopic:String}, fromUnixTimestamp64Micro({lastTime:Int64}))' : '';
    const response = await client.query({
        query: `SELECT topic, toUnixTimestamp64Micro(ts) AS time_us, max(value) AS value FROM scada.metrics
            WHERE topic IN {topics:Array(String)}
              AND ts >= parseDateTime64BestEffort({from:String}, 6, 'UTC')
              AND ts < parseDateTime64BestEffort({to:String}, 6, 'UTC') ${continuation}
            GROUP BY topic, ts ORDER BY topic, ts LIMIT {size:UInt32}`,
        query_params: {
            topics: scope.topics, from: scope.from, to: scope.to, size,
            ...(position && { lastTopic: position.topic, lastTime: position.time_us })
        },
        format: 'JSONEachRow'
    });
    return response.json();
}

function scopedPublication(row, scope) {
    if (!scope.topics.includes(row.topic)) { throw new Error('Telemetry query returned an out-of-scope topic'); }
    const micros = BigInt(row.time_us);
    if (micros % 1000n !== 0n) { throw new Error('Telemetry replay cannot represent a sub-millisecond timestamp'); }
    const point = replay({ topic: row.topic, ts: new Date(Number(micros / 1000n)).toISOString(), value: row.value }, scope.exchange);
    return {
        exchange: point.exchange, routingKey: point.routingKey, body: point.payload,
        options: { mandatory: true, persistent: true, contentType: 'application/json' }
    };
}

async function* scopedPages(client, scope, size) {
    let position;
    for (;;) {
        // eslint-disable-next-line no-await-in-loop -- The previous confirmed page supplies this page's cursor.
        const rows = await scopedPage(client, scope, position, size);
        if (!rows.length) { return; }
        yield rows;
        position = rows.at(-1);
    }
}

async function replayScoped(env, scope, pageSize) {
    const outbound = amqpSink(required(env, 'AMQP_URL'));
    const client = createClient({
        url: scope.source, username: bound(env, 'CLICKHOUSE_USER', 'default'),
        password: env.CLICKHOUSE_PASSWORD || '', request_timeout: 120000
    });
    let records = 0;
    try {
        await outbound.start();
        for await (const page of scopedPages(client, scope, Math.min(pageSize, 256))) {
            await outbound.write(page.map((row) => { return scopedPublication(row, scope); }));
            records += page.length;
        }
    } finally {
        try { await outbound.stop(); } finally { await client.close(); }
    }
    return { from: scope.from, to: scope.to, records };
}

async function replayLegacy(env, { from, to, size }) {
    const connection = await amqp.connect(required(env, 'AMQP_URL'));
    let channel;
    let records = 0;
    try {
        channel = await connection.createConfirmChannel();
        for await (const page of load(env, from, to, size)) {
            // Wait for publisher confirms before reading another page.
            await Promise.all(page.map((row) => {return publish(channel, row)}));
            records += page.length;
        }
    } finally {
        try {
            await channel?.close();
        } finally {
            await connection.close();
        }
    }
    return { from, to, records };
}

/** Republishes stored metrics onto the configured telemetry exchange in bounded batches. */
export default async function replayStoredTelemetry(env) {
    const window = replayWindow(env);
    const scope = scopedReplaySettings(env);
    const result = await (scope ? replayScoped(env, scope, window.size) : replayLegacy(env, window));
    return result;
}
