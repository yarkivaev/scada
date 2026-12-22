import assert from 'assert';
import { virtualClock } from '@yarkivaev/simple-server';
import operator from '../../../../../src/domain/operator/operator.js';
import plantApi from '../../../../../src/application/plantApi.js';
import plantDomain from '../../../../../src/domain/plant/plant.js';
import initialized from '../../../../../src/domain/shared/initialized.js';
import shop from '../../../../../src/domain/plant/shop.js';
import machine from '../../../../../src/domain/plant/machine.js';
import { alert, acknowledgedAlert, alerts } from '../../../../../index.js';

function mockRes() {
    return {
        statusCode: 200,
        body: null,
        writeHead(code) {
            this.statusCode = code;
        },
        end(data) {
            this.body = data;
        }
    };
}

function mockReq(bodyText, meta) {
    const listeners = {};
    const req = {
        method: meta.method,
        url: meta.url,
        headers: meta.headers || {},
        on(event, fn) {
            listeners[event] = fn;
            if (listeners.end) {
                queueMicrotask(() => {
                    if (listeners.data) {
                        listeners.data(Buffer.from(bodyText));
                    }
                    listeners.end();
                });
            }
            return req;
        }
    };
    return req;
}

function buildScene(requireOperator, extras) {
    const extra = extras || {};
    const machineId = `m${Math.floor(Math.random() * 9000 + 1000)}`;
    const uid = `route-${Math.random()}`;
    const captured = [];
    const provider = {
        async list() {
            return [operator(3, uid, 'Elena', 'Volkov', 'Elena Volkov')];
        }
    };
    const history = alerts(alert, acknowledgedAlert);
    const timeline = {
        ...(extra.canonical && { canonical: extra.canonical }),
        list: async (options) => {
            captured.listed = options;
            return extra.listed || [];
        },
        pending: async () => {
            return extra.waiting || [];
        },
        stream: () => {
            return { cancel() {} };
        },
        async rowAt(start, reference) {
            captured.reference = reference;
            return captured.row
                ? { ...captured.row, start_time: start }
                : null;
        },
        async retag(start, tags, properties, audit, reference) {
            captured.push({ start, tags, properties, audit, ...(reference ? {reference} : {}) });
        },
        async respond(requestId, body, audit) {
            captured.push({ requestId, body, audit });
            return { id: requestId, ...body };
        }
    };
    const item = machine(machineId, { sensors: {}, alerts: history, timeline });
    const area = shop('area', initialized({ [machineId]: item }, Object.values), history);
    const p = plantDomain(initialized({ area }, Object.values));
    const api = plantApi('/api/v1', p, {
        clock: virtualClock(() => {
            return new Date();
        }),
        timelineOperator: {
            provider,
            requireOperator,
            defaultUser: 'example-workstation'
        },
        decorateTimeline: extra.decorate
    });
    return { api, machineId, captured };
}

function staleOff(start) {
    const begin = start || new Date();
    return {
        name: 'off',
        start_time: begin,
        end_time: new Date(begin.getTime() + 60000),
        duration: 60,
        options: ['repair'],
        tags: []
    };
}

function paintEmergency(_id, rows) {
    return rows.map((row) => {
        return { ...row, options: ['repair_emergency'] };
    });
}

describe('canonical timeline identity', function() {
    it('publishes the catalog ID and revision rather than using the start as identity', async function() {
        const fieldAnnotations = [{ annotationId: 'field-existing', revision: 2, field: 'note', start: 1000, end: 2000, value: 'inspection' }];
        const row = { ...staleOff(), segmentId: 'catalog-id', revision: 3, targetRevision: 9, fieldAnnotations };
        const scene = buildScene(false, { listed: [row] });
        const res = mockRes();
        await scene.api.handle(mockReq('', { method: 'GET', url: `/api/v1/machines/${scene.machineId}/segments` }), res);
        const [item] = JSON.parse(res.body).items;
        assert.equal(item.segmentId, 'catalog-id');
        assert.equal(item.revision, 3);
        assert.equal(item.targetRevision, 9);
        assert.deepEqual(item.fieldAnnotations, fieldAnnotations);
    });

    it('sends a canonical edit only to the configured write port and rejects a timestamp-only edit', async function() {
        const commands = [];
        const canonical = {
            async rowById(id) {
                assert.equal(id, 'catalog-id');
                return staleOff();
            },
            async update(payload, audit) { commands.push({ payload, audit }); return { status: 'updated' }; }
        };
        const scene = buildScene(false, { canonical });
        const address = { method: 'PATCH', url: `/api/v1/machines/${scene.machineId}/segments` };
        const payload = { segmentId: 'catalog-id', expectedRevision: 3, commandId: 'edit', tags: ['repair'] };
        const res = mockRes();
        await scene.api.handle(mockReq(JSON.stringify(payload), address), res);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(commands[0].payload, payload);
        assert.equal(commands[0].audit.displayName, 'example-workstation');
        const rejected = mockRes();
        await scene.api.handle(mockReq(JSON.stringify({ start: '2026-01-01T00:00:00.000Z', tags: ['repair'] }), address), rejected);
        assert.equal(rejected.statusCode, 400);
        assert.equal(commands.length, 1);
        assert.equal(scene.captured.length, 0, 'legacy timeline was written');
    });

    it('admits an authenticated field edit and maps an overlapping stale edit to a conflict', async function() {
        const canonical = {
            async rowById() { return staleOff(); },
            async update(payload, audit) {
                assert.equal(payload.annotationEdits[0].field, 'note');
                assert.equal(audit.displayName, 'example-workstation');
                throw Object.assign(new Error('Overlap'), { code: 'MARKUP_CONFLICT' });
            }
        };
        const scene = buildScene(false, { canonical });
        const request = { segmentId: 'catalog-id', expectedRevision: 3, targetRevision: 9, commandId: 'field',
            annotationEdits: [{ field: 'note', start: 1000, end: 2000, value: 'inspection' }] };
        const res = mockRes();
        await scene.api.handle(mockReq(JSON.stringify(request), {
            method: 'PATCH', url: `/api/v1/machines/${scene.machineId}/segments`
        }), res);
        assert.equal(res.statusCode, 409);
        assert.equal(JSON.parse(res.body).error.code, 'MARKUP_CONFLICT');
    });
});

describe('timelineRoute operator audit', function() {
    it('passes the displayed phase interval through lookup and operator retag', async function() {
        const scene = buildScene(false);
        const start = '2026-08-01T10:00:00Z';
        const end = '2026-08-01T10:20:00Z';
        const payload = { start, phase:{start,end,name:'off'}, tags:['repair'] };
        const res = mockRes();
        await scene.api.handle(mockReq(JSON.stringify(payload),{
            method:'PATCH',url:`/api/v1/machines/${scene.machineId}/segments`
        }),res);
        assert.equal(res.statusCode,200);
        const wanted = {start_time:new Date(start),end_time:new Date(end),name:'off'};
        assert.deepEqual(scene.captured.reference,wanted);
        assert.deepEqual(scene.captured[0].reference,wanted);
    });

    it('returns 403 when requireOperator is true and operatorId is missing on PATCH', async function() {
        const scene = buildScene(true);
        const res = mockRes();
        const start = new Date().toISOString();
        await scene.api.handle(
            mockReq(JSON.stringify({ start, tags: ['heat'], properties: {} }), {
                method: 'PATCH',
                url: `/api/v1/machines/${scene.machineId}/segments`
            }),
            res
        );
        assert.strictEqual(res.statusCode, 403, 'timeline route did not reject missing operator when required');
    });

    it('resolves displayName from operator cache on PATCH segments', async function() {
        const scene = buildScene(true);
        const res = mockRes();
        const start = new Date().toISOString();
        await scene.api.handle(
            mockReq(JSON.stringify({ start, tags: ['heat'], properties: {}, operatorId: 3 }), {
                method: 'PATCH',
                url: `/api/v1/machines/${scene.machineId}/segments`
            }),
            res
        );
        assert.strictEqual(scene.captured[0].audit.displayName, 'Elena Volkov', 'timeline route did not resolve operator display name');
    });

    it('returns 400 when PATCH tags are outside published options', async function() {
        const scene = buildScene(true);
        scene.captured.row = {
            name: 'off',
            options: ['load'],
            tags: []
        };
        const res = mockRes();
        const start = new Date().toISOString();
        await scene.api.handle(
            mockReq(JSON.stringify({ start, tags: ['pour'], properties: {}, operatorId: 3 }), {
                method: 'PATCH',
                url: `/api/v1/machines/${scene.machineId}/segments`
            }),
            res
        );
        assert.strictEqual(res.statusCode, 400, 'timeline route accepted a tag outside options');
    });
});

describe('timelineRoute decorateTimeline', function() {
    it('returns decorated options on GET segments', async function() {
        const scene = buildScene(false, { listed: [staleOff()], decorate: paintEmergency });
        const res = mockRes();
        await scene.api.handle(
            mockReq('', { method: 'GET', url: `/api/v1/machines/${scene.machineId}/segments` }),
            res
        );
        assert.deepStrictEqual(
            JSON.parse(res.body).items[0].options,
            ['repair_emergency'],
            'GET segments kept stored options'
        );
    });

    it('returns decorated options on GET pending requests', async function() {
        const begin = new Date();
        const scene = buildScene(false, {
            waiting: [{ id: `req-${Math.random()}`, ...staleOff(begin) }],
            decorate: paintEmergency
        });
        const res = mockRes();
        await scene.api.handle(
            mockReq('', { method: 'GET', url: `/api/v1/machines/${scene.machineId}/requests` }),
            res
        );
        assert.deepStrictEqual(
            JSON.parse(res.body).items[0].options,
            ['repair_emergency'],
            'GET requests kept stored options'
        );
    });

    it('accepts a PATCH tag that decorate publishes over stale stored options', async function() {
        const scene = buildScene(true, { decorate: paintEmergency });
        scene.captured.row = staleOff();
        const res = mockRes();
        const start = new Date().toISOString();
        await scene.api.handle(
            mockReq(JSON.stringify({ start, tags: ['repair_emergency'], properties: {}, operatorId: 3 }), {
                method: 'PATCH',
                url: `/api/v1/machines/${scene.machineId}/segments`
            }),
            res
        );
        assert.strictEqual(res.statusCode, 200, 'PATCH rejected a tag that decorate allowed');
    });

    it('rejects a PATCH tag that decorate dropped even when stored options are empty', async function() {
        const scene = buildScene(true, { decorate: paintEmergency });
        scene.captured.row = { name: 'off', options: null, tags: [] };
        const res = mockRes();
        const start = new Date().toISOString();
        await scene.api.handle(
            mockReq(JSON.stringify({ start, tags: ['inspection'], properties: {}, operatorId: 3 }), {
                method: 'PATCH',
                url: `/api/v1/machines/${scene.machineId}/segments`
            }),
            res
        );
        assert.strictEqual(res.statusCode, 400, 'PATCH accepted a tag decorate did not publish');
    });
});

describe('timelineRoute kinds query', function() {
    it('forwards kinds to timeline list', async function() {
        const scene = buildScene(false, { listed: [] });
        const res = mockRes();
        const kind = `axis_${Math.random().toString(36).slice(2, 8)}`;
        await scene.api.handle(
            mockReq('', {
                method: 'GET',
                url: `/api/v1/machines/${scene.machineId}/segments?kinds=${kind}`
            }),
            res
        );
        assert.deepStrictEqual(scene.captured.listed.kinds, [kind], 'GET segments dropped kinds query');
    });

    it('includes kind on GET segment JSON', async function() {
        const begin = new Date();
        const kind = `body_${Math.random().toString(36).slice(2, 8)}`;
        const scene = buildScene(false, {
            listed: [{
                name: '1',
                kind,
                start_time: begin,
                end_time: new Date(begin.getTime() + 1000),
                duration: 1
            }]
        });
        const res = mockRes();
        await scene.api.handle(
            mockReq('', { method: 'GET', url: `/api/v1/machines/${scene.machineId}/segments` }),
            res
        );
        assert.strictEqual(JSON.parse(res.body).items[0].kind, kind, 'GET segments omitted kind');
    });

    it('does not paint a stale duration-zero end as now', async function() {
        const origin = 1_701_700_000_000 + Math.floor(Math.random() * 1e8);
        const staleStart = new Date(origin);
        const staleEnd = new Date(origin + 1000);
        const openStart = new Date(origin + 8_000);
        const scene = buildScene(false, {
            listed: [
                {
                    name: 'on',
                    start_time: staleStart,
                    end_time: staleEnd,
                    duration: 0
                },
                {
                    name: 'on',
                    start_time: openStart,
                    end_time: new Date(origin + 8_500),
                    duration: 0
                }
            ]
        });
        const res = mockRes();
        await scene.api.handle(
            mockReq('', { method: 'GET', url: `/api/v1/machines/${scene.machineId}/segments` }),
            res
        );
        assert.strictEqual(
            JSON.parse(res.body).items[0].end,
            staleEnd.toISOString(),
            'GET painted a stale duration-zero heating as still running'
        );
    });
});
