import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';
import { capacity, serviceRecord } from './serviceRegistry.js';

const inbound = ['accept', 'accept-language', 'content-type', 'content-encoding', 'last-event-id', 'if-none-match', 'if-modified-since', 'range'];
const outbound = ['content-type', 'content-encoding', 'content-range', 'cache-control', 'etag', 'last-modified', 'vary', 'retry-after', 'x-accel-buffering'];
const reserved = ['host', 'connection', 'proxy-authorization', 'proxy-authenticate', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length'];

function select(headers, allow) {
    const denied = new Set([...reserved, ...(headers.connection ?? '').toLowerCase().split(',').map((name) => { return name.trim(); })]);
    return Object.fromEntries(Object.entries(headers).filter(([name]) => { return allow.has(name) && !denied.has(name); }));
}

function open(route, context, options) {
    const { req, path, read, signal } = context;
    const transport = route.url.startsWith('https:') ? https : http;
    const headers = select(req.headers, options.inbound);
    return new Promise((resolve, reject) => {
        const upstream = transport.request(route.url, { method: req.method, path, headers, signal, ca: options.ca });
        const timer = setTimeout(() => { upstream.destroy(new Error('Service deadline')); }, options.timeoutMs);
        upstream.once('response', (response) => {
            clearTimeout(timer);
            resolve(response);
        });
        upstream.on('error', reject);
        upstream.once('close', () => { clearTimeout(timer); });
        if (read) { upstream.end(); } else { req.pipe(upstream); }
    });
}

async function attempt(route, context, options, retry) {
    const response = await open(route, context, options);
    if (response.statusCode >= 500 && retry) {
        response.destroy();
        throw new Error('Service unavailable');
    }
    const { res } = context;
    res.writeHead(response.statusCode, select(response.headers, options.outbound));
    res.flushHeaders();
    await pipeline(response, res);
    return response.statusCode < 500;
}

function fail(res, status) {
    if (res.headersSent || res.destroyed) { res.destroy(); } else { res.writeHead(status).end(); }
}

async function relay(routes, options, context) {
    const { res, read, signal } = context;
    for (const [index, route] of routes.entries()) {
        const retry = read && index + 1 < routes.length;
        try {
            // eslint-disable-next-line no-await-in-loop
            const healthy = await attempt(route.entry, context, options, retry);
            if (!healthy) { route.failed(); }
            return;
        } catch {
            if (signal.aborted || res.destroyed) { return; }
            route.failed();
            if (!retry || res.headersSent) { break; }
        }
    }
    fail(res, routes.length ? 502 : 503);
}

async function forward(routes, options, context) {
    const { req, res } = context;
    const abort = new AbortController();
    function cancel() { abort.abort(); }
    res.once('close', cancel);
    req.once('aborted', cancel);
    try {
        await relay(routes, options, { ...context, signal: abort.signal });
    } finally {
        req.off('aborted', cancel);
        res.off('close', cancel);
    }
}

function target(entry, cooldownMs) {
    let until = 0;
    return {
        entry,
        available() { return Date.now() >= until; },
        failed() { until = Date.now() + cooldownMs; }
    };
}

export default function serviceGateway({ node, timeoutMs = 3000, cooldownMs = 5000, ca, requestHeaders = [], responseHeaders = [] }) {
    const options = { timeoutMs, ca, inbound: new Set([...inbound, ...requestHeaders]), outbound: new Set([...outbound, ...responseHeaders]) };
    let routes = new Map();
    function candidates(service) {
        return [...routes.values()].filter((route) => { return route.entry.service === service && route.available(); })
            .sort((left, right) => { return Number(right.entry.node === node) - Number(left.entry.node === node); });
    }
    return {
        replace(entries) {
            if (entries.length > capacity) { throw new Error('Service gateway capacity exceeded'); }
            const next = new Map();
            for (const entry of entries.map(serviceRecord)) {
                const key = `${entry.service}/${entry.node}`;
                const previous = routes.get(key);
                if (next.has(key)) { throw new Error('Duplicate service node'); }
                next.set(key, previous?.entry.url === entry.url ? { ...previous, entry } : target(entry, cooldownMs));
            }
            routes = next;
        },
        candidates(service) { return candidates(service).map(({ entry }) => { return entry; }); },
        async forward(service, req, res, path = req.url) {
            if (!/^\/(?![/\\])/u.test(path) || /[\r\n]/u.test(path)) { fail(res, 400); return; }
            const read = ['GET', 'HEAD'].includes(req.method);
            if (read) { req.resume(); }
            await forward(candidates(service), options, { req, res, path, read });
        }
    };
}
