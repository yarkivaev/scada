import assert from 'node:assert/strict';
import controlPlacement from '../../src/application/deploy/controlPlacement.js';

describe('control placement declarations', () => {
    const placement = controlPlacement({
        groups: { peers: { prefix: 'reader-', excludeHome: true } }
    });
    const nodes = [{ id: 'reader-a' }, { id: 'reader-b' }];
    const config = {
        nodes, defaultCopies: 2, placement: {
            readCopies: 2, areas: [{ match: 'area-a', read: ['home', 'peers'], calculate: ['cache'] }]
        }
    };
    it('expands home and configured groups for readers and writers', () => {
        const readers = placement.readPlacement(config, ['plant/area-a/metric'], 'reader-a', ['reader-a', 'reader-b']);
        assert.deepEqual(readers, {
            copies: 2, cost: 1, eligibleNodes: ['reader-a', 'reader-b'], preference: ['reader-a', 'reader-b']
        });
        const writer = placement.calculatePlacement(config, 'area-a', 'reader-a', ['reader-a', 'reader-b']);
        assert.deepEqual(writer, { ...readers, copies: 1 });
    });
    it('keeps pinned tasks on their physical reader and rejects conflicting declarations', () => {
        const pinned = placement.taskPlacement({}, nodes[0], config, { pinned: true });
        assert.deepEqual(pinned, { copies: 1, cost: 1, eligibleNodes: ['reader-a'], pinnedNode: 'reader-a' });
        assert.throws(() => { placement.taskPlacement({ copies: 2 }, nodes[0], config, { pinned: true }); }, /pinned/u);
    });
});
