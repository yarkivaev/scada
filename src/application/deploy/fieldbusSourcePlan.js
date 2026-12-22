import { parseSerialSource } from './collectorSourcePlan.js';
import serialLine from '../../infrastructure/streams/serialLine.js';

function registerOrigin(address) {
    const text = new URL(address).searchParams.get('at');
    if (text === null) { return undefined; }
    const origin = parseInt(text, 10);
    if (Number.isNaN(origin)) { throw new Error(`Address at must be a number, got: ${text}`); }
    return origin;
}

function holdingPoint(value, address, profiles) {
    const channel = String(value);
    if (channel.startsWith('holding:')) { return channel; }
    const origin = registerOrigin(address);
    for (const profile of profiles) {
        const entry = profile.layout.find((row) => { return row.channel === channel; });
        if (entry) { return `holding:${(origin ?? profile.origin) + entry.offset}:${profile.order}`; }
    }
    return null;
}

function registerMap(mapping, address, profiles) {
    const next = {};
    for (const [key, value] of Object.entries(mapping || {})) {
        const point = holdingPoint(value, address, profiles);
        if (point === null) { return null; }
        next[key] = point;
    }
    return next;
}

/** Convert named device channels into portable holding points using declared register profiles. */
export function projectRegisterMaps(maps, addresses, profiles) {
    if (!Array.isArray(maps) || !Array.isArray(addresses) || maps.length !== addresses.length) { return null; }
    const rows = maps.map((mapping, index) => { return registerMap(mapping, addresses[index], profiles); });
    return rows.includes(null) ? null : rows;
}

/** Validate the ordered RTU sources sharing one serial port and register window. */
export function sharedRegisterBus(rows, { label, count }) {
    const ports = rows.map(({ from }) => { return parseSerialSource(from); });
    const [first] = ports;
    if (!first) { throw new TypeError(`${label} requires at least one serial source`); }
    if (new Set(ports.map(({ slave }) => { return slave; })).size !== ports.length) {
        throw new Error('duplicate Modbus slave address');
    }
    const at = first.query.get('at');
    const size = first.query.get('count');
    if (!/^\d+$/u.test(at || '') || size !== String(count)) {
        throw new Error(`${label} requires a numeric address and ${count} registers`);
    }
    if (ports.some(({ path, baud, line, query, slave }) => {
        return path !== first.path || baud !== first.baud || line !== first.line || query.toString() !== first.query.toString() || !slave;
    })) { throw new Error(`${label} sources must share one serial bus and register range`); }
    return { at, count: size, ports };
}

function rawSerialPorts(rows, label) {
    const ports = rows.map(({ from }) => { return parseSerialSource(from); });
    if (new Set(ports.map(({ path }) => { return path; })).size !== ports.length) {
        throw new Error(`duplicate ${label} port`);
    }
    if (ports.some(({ slave, query }) => { return slave || query.toString(); })) {
        throw new Error(`${label} serial sources cannot specify a Modbus slave or register range`);
    }
    return ports;
}

/** Validate independent inputs and produce typed serial settings. */
export function rawSerialDevices(rows, { label, name }) {
    return rawSerialPorts(rows, label).map(({ path, baud, line }, index) => {
        const baudRate = Number(baud);
        if (!Number.isFinite(baudRate) || baudRate <= 0) { throw new Error(`Invalid ${label} baud rate`); }
        return { name: name(rows[index]), path, baudRate, ...serialLine(line) };
    });
}

/** Validate independent raw serial inputs and produce the runtime's device-list ABI. */
export function rawSerialDeviceList(rows, { label, name }) {
    return rawSerialPorts(rows, label).map(({ path, baud, line }, index) => { return `${name(rows[index])}:${path}:${baud}:${line}`; }).join(',');
}

/** Group stream URLs by database endpoint in source order, ignoring URL query selectors. */
export function databaseSourceGroups(rows, { port, identity }) {
    const sources = new Map();
    rows.forEach(({ from }) => {
        const address = new URL(from);
        const source = { host: address.hostname, port: Number(address.port || port), database: address.pathname.slice(1), ...identity };
        sources.set(JSON.stringify(source), source);
    });
    return [...sources.values()];
}
