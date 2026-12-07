import assert from 'node:assert/strict';

describe('queue operation permissions', () => {
    it('binds confirmation to authenticated identity and requires administration for autonomous control', async () => {
        const { default: queueCommands } = await import('../../../src/application/control/queueCommands.js');
        const plan = '1'.repeat(64);
        const service = queueCommands({
            status(id) { return { id }; },
            approve(id, actor) { return { id, actor }; },
            mode(mode, actor) { return { mode, actor }; }
        });
        const viewer = { actor: 'viewer', role: 'read' };
        const approver = { actor: 'on-call', role: 'approve' };
        const admin = { actor: 'supervisor', role: 'admin' };
        assert.deepEqual(await service({ action: 'status', id: plan }, viewer), { id: plan });
        await assert.rejects(service({ action: 'approve', id: plan }, viewer), /forbidden/u);
        await assert.rejects(service({ action: 'approve', id: plan, actor: 'forged' }, approver), /command/u);
        assert.deepEqual(await service({ action: 'approve', id: plan }, approver), { id: plan, actor: 'on-call' });
        await assert.rejects(service({ action: 'mode', mode: 'autonomous' }, approver), /forbidden/u);
        assert.deepEqual(await service({ action: 'mode', mode: 'autonomous' }, admin), { mode: 'autonomous', actor: 'supervisor' });
    });
});
