import http from 'http';
import { stompSource } from '../infrastructure/streams/index.js';
import plantApi from './plantApi.js';
import pgAlerts from '../infrastructure/persistence/pg/alerts.js';
import postgresPool from '../infrastructure/persistence/postgresPool.js';
import stompAlerts from '../infrastructure/messaging/stomp/alerts/stompAlerts.js';
import stompTimelineSegments from '../infrastructure/messaging/stomp/stompTimelineSegments.js';
import userDecisions from '../infrastructure/messaging/stomp/userDecisions.js';
import segmentRetags from '../infrastructure/messaging/stomp/segmentRetags.js';
import { parseRequestTimeoutMs, virtualClock } from '@yarkivaev/simple-server';
import inspectUpgrade from '../infrastructure/http/plant/inspect/inspectUpgrade.js';
import gateTimelineBuses from './gateTimelineBuses.js';
import { watchPhaseChanges } from '../infrastructure/persistence/pg/phaseChanges.js';

function stompCollectorFactory(stompUrl, destination, credentials) {
    return (collector) => {
        const src = stompSource(stompUrl, destination, collector, credentials);
        src.start();
        return src;
    };
}

function timelineBusesInPlant(p) {
    const buses = {};
    for (const area of Object.values(p.shops.get())) {
        for (const [id, item] of Object.entries(area.machines.get())) {
            if (item.timeline && item.timeline.bus) {
                buses[id] = item.timeline.bus;
            }
        }
    }
    return buses;
}

/**
 * STOMP destination for live HMI timeline segments.
 *
 * @example
 *   stompSource(url, timelineSegmentDestination, collector, credentials);
 */
export const timelineSegmentDestination = '/exchange/scada.segments/#';

function stompQueueName(destination) {
    const queue = /^(?:(?:\/amq)?\/queue\/)?(?<name>[^/]+)$/u.exec(destination);
    const replyQueue = /^\/reply-queue\/(?<name>.+)$/u.exec(destination);
    return (queue ?? replyQueue)?.groups.name.replaceAll('%2F', '/');
}

export function siteSubscriptionDestinations(stomp) {
    const namedQueue = /^\/amq\/queue\/[^\s/]+$/u;
    const timelineDestination = stomp.timelineDestination || timelineSegmentDestination;
    if (stomp.predeclared && !namedQueue.test(timelineDestination)) {
        throw new Error('Site STOMP subscriptions require a predeclared /amq/queue/ destination');
    }
    if (stomp.alertDestination && (!namedQueue.test(stomp.alertDestination)
        || stompQueueName(stomp.alertDestination) === stompQueueName(timelineDestination))) {
        throw new Error('Site STOMP alerts require a separate predeclared /amq/queue/ destination');
    }
    const alertDestination = stomp.alertDestination || (stomp.predeclared ? null : '/exchange/scada.alerts');
    return { timelineDestination, alertDestination };
}

function wireTimelineSegments(stomp, plant) {
    const buses = timelineBusesInPlant(plant);
    if (Object.keys(buses).length === 0) { return undefined; }
    const pool = postgresPool({});
    const changes = pool && watchPhaseChanges(pool,buses);
    const broker = stomp?.url && stompTimelineSegments(
        stompCollectorFactory(stomp.url,stomp.timelineDestination,{login:stomp.login,passcode:stomp.passcode,host:stomp.host}),
        gateTimelineBuses(buses,pool)
    );
    if (!changes && !broker) { return undefined; }
    let closing;
    return {
        stop() {
            closing ??= Promise.resolve().then(async () => {
                broker?.stop();
                changes?.stop();
                await pool?.end();
            });
            return closing;
        }
    };
}

async function initStomp(stomp, translations, requirePool) {
    if (!stomp || !stomp.url) {
        return {};
    }
    const pool = postgresPool({});
    if ((requirePool || stomp.predeclared) && !pool) {
        throw new Error('SUPERVISOR_STATE_PG_URL is required for plant server alerts');
    }
    const credentials = { login: stomp.login, passcode: stomp.passcode, host: stomp.host };
    let alerts;
    if (pool) {
        const source = stomp.alertDestination ? stompCollectorFactory(stomp.url, stomp.alertDestination, credentials) : null;
        alerts = stompAlerts(pgAlerts(pool), source, translations || {}, source ? 0 : 1000);
        await alerts.init();
    }
    const decisions = userDecisions({
        stompUrl: stomp.url,
        login: stomp.login,
        passcode: stomp.passcode,
        host: stomp.host
    });
    const segments = segmentRetags({
        stompUrl: stomp.url,
        login: stomp.login,
        passcode: stomp.passcode,
        host: stomp.host
    });
    return { alerts, userDecisions: decisions, segments, closeAlerts: async () => {
        alerts?.stop();
        await pool?.end();
    } };
}

/**
 * Generic HTTP plant server with optional STOMP alerts and user decisions.
 *
 * Multi-kind operations come from plant.operations built with kindSources
 * (e.g. plantOperations(persistence, { temp })).
 *
 * @param {object} config - port, basePath, plantFactory, extraRoutes, translations, stomp, requirePool, decorateTimeline
 * @returns {Promise<object>} server, plant, api, segments
 *
 * @example
 *   await plantServer({ port: 3000, basePath: '/api/v1', plantFactory, extraRoutes });
 */
export default async function plantServer(config) {
    const stomp = config.stomp && { ...config.stomp, ...siteSubscriptionDestinations(config.stomp) };
    const { alerts, userDecisions: decisions, segments: retags, closeAlerts } = await initStomp(stomp, config.translations, config.requirePool);
    const p = await config.plantFactory({ alerts, userDecisions: decisions, segments: retags });
    const external = process.env.SINK_DB_PROFILE === 'central' && process.env.EXTERNAL_SEGMENT_PROJECTION === 'true';
    const segments = external ? undefined : wireTimelineSegments(stomp, p);
    const clock = virtualClock(() => {
        return new Date();
    });
    const requestTimeoutMs = parseRequestTimeoutMs(process.env.REQUEST_TIMEOUT_MS);
    const basePath = config.basePath || '/api/v1';
    const extra = config.extraRoutes ? config.extraRoutes(basePath, p, clock) : [];
    const api = plantApi(basePath, p, {
        clock,
        heartbeat: config.heartbeat || 1000,
        requestTimeoutMs,
        extraRoutes: extra,
        tagCatalog: config.tagCatalog,
        timelineOperator: config.timelineOperator,
        operationDecisions: config.operationDecisions,
        owners: config.owners,
        decorateTimeline: config.decorateTimeline
    });
    const server = http.createServer((req, res) => {
        return api.handle(req, res);
    });
    server.once('close', () => {
        void closeAlerts?.().catch(error => { process.stderr.write(`[scada] alert shutdown failed: ${error.message}\n`); });
        void segments?.stop().catch(error => { process.stderr.write(`[scada] timeline shutdown failed: ${error.message}\n`); });
    });
    server.on('upgrade', (req, socket, head) => {
        inspectUpgrade(p, req, socket, head);
    });
    await new Promise((resolve) => {
        server.listen(config.port, resolve);
    });
    return { server, plant: p, api, segments };
}
