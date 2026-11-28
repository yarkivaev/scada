import { scopeControlSecrets } from './compileControlCatalog.js';

function historySink(node, queue, { groups, exchange, target }) {
    return {
        id: `telemetry-${node}`, type: 'amqp',
        url: target ? scopeControlSecrets({ $secret: 'AMQP_URL' }, node) : { $secret: 'AMQP_URL' },
        ...(target && { routingKeyPrefix: target }),
        options: {
            exchanges: [{ name: exchange, type: 'topic', options: { durable: true } }],
            queues: [{ name: queue, options: { durable: true, autoDelete: false } }],
            bindings: groups.map((pattern) => { return { queue, exchange, pattern }; })
        }
    };
}

function historySinks(spec, node, config, { historyNodes, keyPrefix, historyBindings, historyExchange }) {
    if (!spec.config.devices) {
        return [historySink(node, config.historyQueue, { exchange: historyExchange, groups: historyBindings(node) })];
    }
    return config.nodes.filter(({ id }) => { return historyNodes(id); }).map(({ id }) => {
        return historySink(id, config.historyQueue, { exchange: historyExchange, groups: historyBindings(id), target: keyPrefix(id) });
    });
}

/** Bind a deployed reader to its declared sink topology and delivery mode. */
export default function controlReaderSpec(spec, node, config, ports) {
    const { delivery, pinCredentials, readerExchanges, sinkOptions, historyAdapter } = ports;
    const result = { ...(pinCredentials(spec) ? scopeControlSecrets(spec, node) : spec), delivery: delivery(spec) };
    if (Object.hasOwn(readerExchanges, spec.adapter)) {
        const exchange = readerExchanges[spec.adapter];
        const options = sinkOptions(exchange);
        result.sink = { ...result.sink, options };
        result.sinks = [{ id: `${node}-${exchange}`, type: 'amqp', url: result.sink.url, options }];
    }
    if (spec.adapter === historyAdapter) { result.sinks = historySinks(spec, node, config, ports); }
    return result;
}
