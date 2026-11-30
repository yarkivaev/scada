import assert from 'node:assert';
import readDocument from '../../src/application/deploy/readDocument.js';

describe('readDocument', function() {
    it('keeps a nested machine id from a system document', function() {
        const id = `m${Math.random().toString(36).slice(2, 8)}`;
        const document = readDocument([
            'namespace:',
            '  - id: mill',
            '    nodes:',
            `      - id: ${id}`,
            '        kind: unit',
            '        service:',
            '          port: 502'
        ].join('\n'));
        assert.strictEqual(
            document.namespace[0].nodes[0].id,
            id,
            'readDocument dropped the nested machine id'
        );
    });

    it('keeps the flow name beside a from block', function() {
        const point = `holding:${4000 + Math.floor(Math.random() * 20)}:cdab`;
        const document = readDocument([
            'fan_in:',
            '  - from:',
            `      voltage: ${point}`,
            '    name: mill/hall/unit/electrical'
        ].join('\n'));
        assert.strictEqual(
            document.fan_in[0].name,
            'mill/hall/unit/electrical',
            'readDocument dropped the flow name beside a from block'
        );
    });

    it('keeps an edge API URL that contains colons', function() {
        const port = 30000 + Math.floor(Math.random() * 1000);
        const api = `http://192.0.2.9:${port}/api/v1`;
        const document = readDocument([
            'servers:',
            '  - id: edge',
            `    api: ${api}`
        ].join('\n'));
        assert.strictEqual(document.servers[0].api, api, 'readDocument truncated the site API');
    });

    it('loads an included mapping before the contour', function() {
        const signal = `s${Math.random().toString(36).slice(2, 7)}\u00e9`;
        const files = {
            'maps.yaml': ['mappings:', '  drive:', `    voltage: ${signal}`].join('\n')
        };
        const document = readDocument(
            ['include:', '  - maps.yaml', 'servers:', '  - id: lab'].join('\n'),
            (name) => {
                return files[name];
            }
        );
        assert.strictEqual(
            document.mappings.drive.voltage,
            signal,
            'readDocument dropped an included mapping'
        );
    });

    it('loads one server per file in the declared order', function() {
        const files = {
            'catalog.yaml': 'servers:\n  - id: spare\nprofiles:\n  edge:\n    enabled: true\n',
            'servers/line.yaml': 'id: line\nprofile: edge\n',
            'servers/archive.yaml': 'id: archive\napi: https://archive.example.test\n'
        };
        const document = readDocument([
            'include: catalog.yaml',
            'serverIncludes:',
            '  - servers/line.yaml',
            '  - servers/archive.yaml'
        ].join('\n'), (name) => { return files[name]; });
        assert.deepStrictEqual(document, {
            profiles: { edge: { enabled: true } },
            servers: [
                { id: 'line', profile: 'edge' },
                { id: 'archive', api: 'https://archive.example.test' }
            ]
        });
    });

    it('rejects ambiguous, malformed and duplicate server declarations', function() {
        const load = () => { return 'id: line\n'; };
        const includes = 'serverIncludes:\n  - servers/line.yaml\n';
        assert.throws(() => { readDocument(includes); }, /needs a reader/u);
        assert.throws(() => { readDocument(`${includes}servers: []\n`, load); }, /inline servers/u);
        assert.throws(() => { readDocument('serverIncludes: servers/line.yaml', load); }, /list of paths/u);
        assert.throws(() => { readDocument(includes, () => { return 'profile: edge'; }); }, /servers\/line\.yaml.*server id/u);
        assert.throws(() => { readDocument(`${includes}  - servers/other.yaml\n`, load); }, /duplicate server id line/u);
    });

    it('keeps the existing merge rule for ordinary server lists', function() {
        const document = readDocument('include: catalog.yaml\nservers: []\n', () => {
            return 'servers:\n  - id: spare\n';
        });
        assert.deepStrictEqual(document.servers, []);
    });
});
