import assert from 'node:assert/strict';
import { projectTopology } from '../../src/infrastructure/deploy/index.js';

describe('projectTopology', () => {
    it('expands named sensor profiles and projects namespace nodes with configured bindings', () => {
        const { topology, namespace } = projectTopology({
            plant: 'works', title: 'Works', silenceSeconds: 42,
            shops: [{ id: 'shop', label: 'Shop' }],
            machines: [{ id: 'motor', shop: 'shop', kind: 'drive', label: 'Motor', device: 'meter', sensorProfile: 'power' }],
            sensorProfiles: { power: { meter: [{ key: 'kw', label: 'Power', unit: 'kW', channel: '0' }] } }
        }, { meter: 'line/{device}/{channel}' });
        assert.deepEqual(namespace().map(({ path }) => { return path; }), ['works', 'works/shop', 'works/shop/motor', 'works/shop/motor/kw']);
        assert.deepEqual(namespace().at(-1).binding, { topic: 'line/meter/0', unit: 'kW' });
        assert.equal(namespace().at(-1).silence, 42);
        assert.equal(Object.isFrozen(topology().machines[0].sensors), true);
    });
});
