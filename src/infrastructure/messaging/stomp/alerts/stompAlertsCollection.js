import pubsub from '../../../../domain/shared/pubsub.js';
import persistedAlertRefresh from './persistedAlertRefresh.js';
import stompAlertsInit from './stompAlertsInit.js';
import { build, consume } from './stompAlertsLogic.js';

/**
 * @param {object} hydrate - alert hydration port
 * @param {function} source - STOMP source factory
 * @param {object} translations - rule name map
 * @returns {object} alerts collection
 */
export default function stompAlertsCollection(hydrate, source, translations = {}, refreshMs = 0) {
    const items = [];
    const bus = pubsub();
    const state = { items, bus, counter: 0 };
    const projection = source ? null : persistedAlertRefresh(hydrate, state, refreshMs);
    let subscription = null;
    return {
        async init() {
            await stompAlertsInit(hydrate, items, state, translations);
            if (projection) {
                projection.start();
                return;
            }
            subscription = source({
                accept(raw) {
                    consume(raw, state, translations);
                }
            });
        },
        trigger(message, timestamp, object, name) {
            state.counter += 1;
            const id = source ? state.counter : `local-${state.counter}`;
            const alert = build({ id, message, timestamp, machine: object, acknowledged: false, name });
            items.push(alert);
            bus.emit({ type: 'created', alert });
            return alert;
        },
        all(...filters) {
            return items.filter((a) => {
                return filters.every((filter) => {
                    return filter(a);
                });
            });
        },
        find(id) {
            return items.find((a) => {
                return a.id === id;
            });
        },
        stream: bus.stream,
        refresh: projection?.refresh,
        stop() {
            projection?.stop();
            if (subscription) {
                subscription.stop();
            }
        }
    };
}
