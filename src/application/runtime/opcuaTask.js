import opcuaSource from '../../infrastructure/opcua/source.js';
import opcuaHealth from '../../infrastructure/opcua/health.js';
import { TELEMETRY } from '../../infrastructure/opcua/publishOpcuaRecord.js';
import amqpSink from '../../infrastructure/streams/amqpSink.js';
import compositeLifecycle from './compositeLifecycle.js';
import spooledOutput, { amqpDestinations } from './spooledOutput.js';

function schedulePulse(fn) {
    const timer = setInterval(fn, 1000);
    timer.unref();
    return () => { clearInterval(timer); };
}

function validate(spec) {
    if (!['live', 'spooled'].includes(spec.delivery)) { throw new TypeError('OPC UA requires explicit live delivery'); }
    if (!Array.isArray(spec.source?.connections) || !spec.source.connections.length || !spec.sink?.url) {
        throw new TypeError('OPC UA connections and telemetry sink required');
    }
    if (spec.source.connections.some(({ healthRequired }) => { return healthRequired !== undefined && typeof healthRequired !== 'boolean'; })) {
        throw new TypeError('OPC UA healthRequired must be boolean');
    }
}

function outputFor(spec, context, sink, failed) {
    if (spec.delivery === 'spooled') {
        return spooledOutput({ ...context, report(event) { if (event.state !== 'running') { context.report?.(event); } } },
            spec.sinks ?? amqpDestinations(spec.sink.url, TELEMETRY));
    }
    return sink(spec.sink.url, { exchanges: [{ name: TELEMETRY, type: 'topic', options: { durable: true } }], onError: failed });
}

function taskFor(spec, context, { publish, source, sink, now, schedule }) {
    const { connections } = spec.source;
    const emit = {};
    const health = opcuaHealth(connections, context.report, { now, schedule, pulse(value, device) {
        return emit.publish?.({ device, key: 'source_alive' }, value);
    } });
    const output = outputFor(spec, context, sink, health.failed);
    emit.publish = publish(output);
    const input = source(connections, { async accept({ channel, value }) {
        context.signal.throwIfAborted();
        try {
            await emit.publish(channel, value);
            health.good(channel);
        } catch (error) {
            health.failed(error);
            throw error;
        }
    } }, { signal: context.signal, budget: context.budget, onError: health.failed });
    const lifecycle = compositeLifecycle({ inputs: [input], outputs: [output] });
    return { start: () => { return lifecycle.start(); }, async stop() { health.stop(); await lifecycle.stop(); } };
}

/** Own OPC UA input, health and delivery around an application sample mapper. */
export default function opcuaTask({ publish, source = opcuaSource, sink = amqpSink, now = Date.now, schedule = schedulePulse }) {
    return {
        validate,
        resources(spec) {
            return spec.source.connections.map((connection) => { return `opcua:${connection.url}`; });
        },
        create(spec, context) { return taskFor(spec, context, { publish, source, sink, now, schedule }); }
    };
}
