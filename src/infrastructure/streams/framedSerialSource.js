import { intervalSource } from '@yarkivaev/source-to-sink';
import serialSource from './serialSource.js';

/** Assemble framed serial input and periodic flushing using a caller-supplied decoder. */
export default function framedSerialSource(devices, { extract, accept, flush }, { openPort, intervalMs, onError, deviceKey = ({ path }) => { return path; } }) {
    const buffers = new Map();
    const serial = serialSource(devices, {
        accept({ device, chunk }) {
            const key = deviceKey(device);
            const accumulated = (buffers.get(key) ?? '') + chunk.toString('ascii');
            buffers.delete(key);
            const extraction = extract(accumulated);
            buffers.set(key, extraction.remainder());
            return extraction.messages().reduce(async (previous, frame) => {
                await previous;
                await accept(device, frame);
            }, Promise.resolve());
        }
    }, { openPort, onError });
    const periodic = intervalSource(intervalMs, { accept() { return flush(); } }, { onError });
    return {
        async start() { await serial.start(); await periodic.start(); },
        async stop() { try { await serial.stop(); } finally { await periodic.stop(); } }
    };
}
