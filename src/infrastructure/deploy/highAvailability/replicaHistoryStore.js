import historyPg from '../../persistence/pg/history.js';
import { fromPool } from './historyWatermark.js';

/** Attach the replica watermark to the shared history store for a configured receiver. */
export default function replicaHistoryStore(pool, options) {
    return { ...historyPg(pool, options), watermark() { return fromPool(pool); } };
}
