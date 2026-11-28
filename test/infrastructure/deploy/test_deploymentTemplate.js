import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

describe('deployment templates', () => {
    async function template() {
        const url = new URL('../../../src/infrastructure/deploy/deploymentTemplate.js', import.meta.url);
        await readFile(url).catch(() => { assert.fail('no deployment template compiler'); });
        return (await import(url)).default;
    }

    it('preserves reference types and expands a resource without altering protocol tokens', async () => {
        const render = await template();
        const token = ['$', '{TOKEN}'].join('');
        assert.deepEqual(render({
            image: { $ref: 'app.image' },
            enabled: { $ref: 'app.enabled' },
            environment: { $string: { $ref: 'app.enabled' } },
            contents: { $text: { $ref: 'app.asset' } },
            policy: { $json: { service: '{{app.image}}', command: token } }
        }, { app: { image: 'fixture', enabled: false, asset: 'config.txt' } }, {
            text(name) { return name === 'config.txt' ? '{{app.image}}:raw' : assert.fail(name); }
        }), { image: 'fixture', enabled: false, environment: 'false', contents: '{{app.image}}:raw',
            policy: JSON.stringify({ service: 'fixture', command: token }) });
    });

    it('rejects missing or inherited paths and non-scalar interpolations', async () => {
        const render = await template();
        assert.throws(() => { render({ $ref: 'constructor' }, {}); }, /Unknown template reference/u);
        assert.throws(() => { render('{{config}}', { config: {} }); }, /must be scalar/u);
    });
});
