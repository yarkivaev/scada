import loadSeries from './loadMetricSeries.js';
import locate from './locateMachineMetric.js';

/**
 * Reads measurements for every requested path.
 *
 * @param {object} plant - plant hierarchy
 * @param {object} args - paths, from, to, step, mode
 * @returns {Promise<object>} points payload
 *
 * @example
 *   readMeasurements(plant, { paths: ['site/unit/power'], from, to, step: 60 });
 */
function readMeasurements(plant, args) {
    const jobs = args.paths.map((path) => {
        return loadSeries(plant, path, args);
    });
    return Promise.all(jobs).then((lists) => {
        return { points: lists.flat() };
    });
}

/**
 * Reads timeline segments for the machine on a path.
 *
 * @param {object} plant - plant hierarchy
 * @param {object} args - path, from, to, kinds
 * @returns {Promise<Array>} segment rows
 *
 * @example
 *   readSegments(plant, { path: 'site/unit', from, to });
 */
async function readSegments(plant, args) {
    const { machine } = locate(plant, args.path);
    if (!machine.timeline || typeof machine.timeline.list !== 'function') {
        return [];
    }
    const rows = await machine.timeline.list({ from: args.from, to: args.to });
    if (!args.kinds) {
        return rows;
    }
    return rows.filter((row) => {
        return args.kinds.includes(row.kind || row.name);
    });
}

/**
 * Reads operations for the machine on a path.
 *
 * @param {object} plant - plant hierarchy
 * @param {object} args - path, kind, from, to
 * @returns {Promise<Array>} operation rows
 *
 * @example
 *   readOperations(plant, { path: 'site/unit', kind: 'bath', from, to });
 */
function readOperations(plant, args) {
    const { machine } = locate(plant, args.path);
    if (!plant.operations || typeof plant.operations.listForMachine !== 'function') {
        return Promise.resolve([]);
    }
    return plant.operations.listForMachine(machine.name(), args.kind, {
        from: args.from,
        to: args.to
    });
}

/**
 * Reads alerts for the machine on a path.
 *
 * @param {object} plant - plant hierarchy
 * @param {object} args - path, from, to
 * @returns {Promise<Array>|Array} alert rows
 *
 * @example
 *   readAlerts(plant, { path: 'site/unit', from, to });
 */
function readAlerts(plant, args) {
    const { machine } = locate(plant, args.path);
    if (plant.alerts && typeof plant.alerts.list === 'function') {
        return plant.alerts.list({
            from: args.from,
            machine: machine.name(),
            to: args.to
        });
    }
    const start = Date.parse(args.from);
    const stop = Date.parse(args.to);
    return machine.alerts().filter((item) => {
        const at = item.timestamp instanceof Date ? item.timestamp.getTime() : Date.parse(item.timestamp);
        return at >= start && at <= stop;
    });
}

/**
 * Reads latest values under a path.
 *
 * @param {object} plant - plant hierarchy
 * @param {object} args - path
 * @returns {Promise<object>} state payload
 *
 * @example
 *   readState(plant, { path: 'site/unit/power' });
 */
async function readState(plant, args) {
    const found = locate(plant, args.path);
    if (found.metric && found.machine.sensors[found.metric]) {
        const row = await found.machine.sensors[found.metric].current();
        if (!row.found) {
            return { found: false };
        }
        return {
            found: true,
            time: row.timestamp.toISOString(),
            unit: row.unit,
            value: row.value
        };
    }
    const keys = Object.keys(found.machine.sensors || {});
    const items = await Promise.all(keys.map(async (key) => {
        const row = await found.machine.sensors[key].current();
        return { found: row.found === true, key, time: row.timestamp && row.timestamp.toISOString(), value: row.value };
    }));
    return { items };
}

/**
 * Builds named-tool ports over a plant and optional SQL extras.
 *
 * @param {object} plant - plant hierarchy
 * @param {object} extras - cursor, queryClickhouse, optional queryPostgres
 * @returns {object} analyticsMcp ports
 *
 * @example
 *   plantReadPorts(plant, { cursor, queryClickhouse });
 */
export default function plantReadPorts(plant, extras) {
    const ports = {
        alerts(args) {
            return readAlerts(plant, args);
        },
        cursor(args) {
            return extras.cursor(args);
        },
        measurements(args) {
            return readMeasurements(plant, args);
        },
        operations(args) {
            return readOperations(plant, args);
        },
        queryClickhouse(sql) {
            return extras.queryClickhouse(sql);
        },
        samples(args) {
            return loadSeries(plant, args.path, { from: args.from, mode: 'samples', to: args.to });
        },
        segments(args) {
            return readSegments(plant, args);
        },
        state(args) {
            return readState(plant, args);
        }
    };
    if (typeof extras.queryPostgres === 'function') {
        ports.queryPostgres = extras.queryPostgres;
    }
    return ports;
}
