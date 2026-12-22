import serialLine from './serialLine.js';

const lineFormat = /^[0-9][NOE][0-9]$/u;

function parse(spec, label) {
    const parts = spec.split(':');
    if (parts.length < 4) {
        throw new Error(`${label} device spec must be machine:path:baud:line, got ${spec}`);
    }
    const [name] = parts;
    const line = parts.at(-1);
    const baudRate = Number(parts.at(-2));
    const path = parts.slice(1, -2).join(':');
    if (!name || !path || !Number.isFinite(baudRate) || baudRate <= 0 || !lineFormat.test(line)) {
        throw new Error(`${label} device spec is invalid: ${spec}`);
    }
    return { name, path, baudRate, ...serialLine(line) };
}

/** Parse comma-separated named serial devices with optional colons in their paths. */
export default function namedSerialDevices(raw, { variable, label }) {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
        throw new Error(`${variable} must be a non-empty string`);
    }
    return raw.split(',').map((item) => { return parse(item.trim(), label); });
}
