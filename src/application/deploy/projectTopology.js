import freezeDeploymentDocument from './frozen.js';

function node(kind, parent, id, title, { silence, binding }) {
    return Object.freeze({ ...(binding && { binding }), kind, parent, path: parent ? `${parent}/${id}` : id, silence, title });
}

function metricNodes(machine, parent, topics, silence) {
    return Object.entries(topics).flatMap(([source, template]) => {
        return (machine.sensors?.[source] ?? []).map((sensor) => {
            const values = { ...machine, ...sensor };
            const topic = template.replace(/\{(?<field>\w+)\}/gu, (token, key) => {
                if (!Object.hasOwn(values, key)) { throw new TypeError(`Unknown topology binding field ${key}`); }
                return String(values[key]);
            });
            return node('metric', parent, sensor.key, sensor.label,
                { silence, binding: Object.freeze({ topic, unit: sensor.unit }) });
        });
    });
}

/** Project a plant topology and a flat namespace using declared sensor binding templates. */
export default function projectTopology(document, topics = {}) {
    const { sensorProfiles, silenceSeconds, ...layout } = freezeDeploymentDocument(document);
    const machines = layout.machines.map(({ sensorProfile, ...machine }) => {
        return Object.freeze({ ...machine, ...(sensorProfile && { sensors: sensorProfiles?.[sensorProfile] }) });
    });
    const projected = Object.freeze({ ...layout, machines: Object.freeze(machines) });
    return {
        topology() { return projected; },
        namespace() {
            return Object.freeze([
                node('plant', '', layout.plant, layout.title, { silence: silenceSeconds }),
                ...layout.shops.map(({ id, label }) => { return node('shop', layout.plant, id, label, { silence: silenceSeconds }); }),
                ...machines.flatMap((machine) => {
                    const equipment = node(machine.kind, `${layout.plant}/${machine.shop}`, machine.id, machine.label, { silence: silenceSeconds });
                    return [equipment, ...metricNodes(machine, equipment.path, topics, silenceSeconds)];
                })
            ]);
        }
    };
}
