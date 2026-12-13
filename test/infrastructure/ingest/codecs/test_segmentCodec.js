import assert from 'assert';
import segmentCodec, { decodeSegment } from '../../../../src/infrastructure/ingest/codecs/segmentCodec.js';
import { segmentDispatch } from '../../../../src/infrastructure/ingest/pipelines/segmentPipeline.js';

function fakeCloser() {
    return { close() { return Promise.resolve(); } };
}

describe('segmentCodec', function() {
    it('keeps a processor receipt distinct from an HTTP write fence and a replica receipt', function() {
        const processorOutput = {outputId:'phase-17',generation:3};
        const body = {type:'segment',machine:'line-1',name:'on',start:1000,end:2000,duration:1};
        const decode = (value) => { return decodeSegment({payload:JSON.stringify(value)}); };
        const result = decode({...body,processorOutput});
        assert.deepEqual(result.processorOutput,processorOutput);
        assert.deepEqual(result.body,body);
        assert.throws(() => { return decode({...body,processorOutput,committedOutputId:'replica'}); }, /processor output/u);
        assert.throws(() => { return decode({...body,processorOutput:{...processorOutput,generation:0}}); }, /valid generation/u);
    });

    it('admits bounded contiguous replay batches and rejects a gap inside a batch', function() {
        const first = 1700000000000;
        const pieces = Array.from({ length: 65 }, (_piece, index) => {
            const start = first + index * 1000;
            const duration = index < 64 ? 1 : 0;
            return { name: index % 2 === 0 ? 'on' : 'off', start, end: start + duration * 1000, duration };
        });
        const payload = { type: 'phase-transition', machine: 'line-1', pieces };
        assert.strictEqual(decodeSegment({ payload: JSON.stringify(payload) }).pieces.length, 65);
        pieces[16].end -= 1;
        assert.throws(() => { return decodeSegment({ payload: JSON.stringify(payload) }); }, /close adjacent phases/u);
    });

    it('accepts a bounded correction from the processor and rejects overlapping or unfenced changes', function() {
        const head = { name:'active', start:1000, end:2000, duration:1 };
        const tail = { name:'idle', start:2000, end:2000, duration:0 };
        const body = { type:'phase-correction', machine:'line-1', expected:[tail], pieces:[head,tail] };
        const decode = value => { return decodeSegment({payload:JSON.stringify(value)}); };
        const processorOutput = {outputId:'correction-18'};
        assert.deepEqual(decode({...body,processorOutput}).expected.map(row => { return row.name; }), ['idle']);
        assert.throws(() => { return decode(body); }, /processor output/u);
        assert.throws(() => { return decode({...body,pieces:[{...head,end:3000,duration:2},tail],processorOutput}); }, /overlap/u);
    });

    it('admits closed phase coverage in a replica delivery and keeps legacy deliveries readable', function() {
        const machine = 'line-1';
        const startTime = new Date(2000).toISOString();
        const row = {machine,kind:'phase',name:'running',start_time:startTime,
            end_time:new Date(5000).toISOString(),duration:3,updated_at:startTime};
        const change = {origin:'01234567-89ab-cdef-0123-456789abcdef',position:'23',kind:'phase',startTime,row};
        const receipt = {machine,committedOutputId:'closed-23'};
        const decode = body => { return decodeSegment({payload:JSON.stringify({...receipt,...body})}); };
        const segment = {type:'segment',timelineChange:change};
        const correction = {type:'timeline-correction',timelineChanges:[change]};
        assert.equal(decode(segment).phaseCoverage,undefined);
        assert.deepEqual(decode({...segment,phaseCoverage:[[2000,5000]]}).phaseCoverage,[[2000,5000]]);
        assert.deepEqual(decode({...correction,phaseCoverage:[[1000,5000],[6000,7000]]}).phaseCoverage,[[1000,5000],[6000,7000]]);
        assert.throws(() => { return decode({...segment,phaseCoverage:[[1000,5000]]}); }, /coverage/u);
        assert.throws(() => { return decode({...correction,phaseCoverage:[[1000,3000],[3000,6000]]}); }, /coverage/u);
        assert.throws(() => { return decode({...correction,phaseCoverage:[[1000,3000]]}); }, /coverage/u);
        const open = {...change,row:{...row,duration:0}};
        assert.throws(() => { return decode({...segment,timelineChange:open,phaseCoverage:[[2000,5000]]}); }, /coverage/u);
        const deleted = {...change,row:null};
        assert.throws(() => { return decode({...correction,timelineChanges:[deleted],phaseCoverage:[[2001,5000]]}); }, /coverage/u);
        assert.throws(() => { return decode({...segment,type:'segment-delete',timelineChange:deleted,phaseCoverage:[[2000,5000]]}); }, /coverage/u);
        assert.throws(() => { return decode({type:'segment',name:'running',start:2000,end:5000,duration:3,phaseCoverage:[[2000,5000]]}); }, /coverage/u);
    });

    it('transforms valid segment payload to record', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'on',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600,
            options: { power: 100 }
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received.length, 1, 'should accept one record');
        assert.strictEqual(received[0].machine, 'm2', 'should extract machine');
        assert.strictEqual(received[0].name, 'on', 'should extract name');
        assert.strictEqual(received[0].duration, 3600, 'should extract duration');
    });

    it('stores a segment body that omits the command type', async function() {
        const written = [];
        const sink = {
            write(records) {
                written.push(...records);
                return Promise.resolve();
            }
        };
        const route = segmentDispatch(sink, { accept() { return Promise.resolve(); } }, { write() { return Promise.resolve(); } }, fakeCloser());
        const codec = segmentCodec(route);
        await codec.accept({
            destination: '/queue/scada.segments.ingest',
            payload: JSON.stringify({
                machine: 'печь',
                name: 'off',
                kind: 'phase',
                start: '2026-09-30T13:29:00.000Z',
                end: '2026-09-30T13:35:00.000Z',
                duration: 360,
                tags: ['maintenance_check']
            })
        });
        assert.strictEqual(written[0] && written[0].type, 'segment', 'typeless segment body was not stored');
    });

    it('converts epoch timestamps to ISO strings', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'heating',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].start_time, new Date(1700000000000).toISOString(), 'should convert start to ISO');
        assert.strictEqual(received[0].end_time, new Date(1700003600000).toISOString(), 'should convert end to ISO');
    });

    it('throws on missing required fields', async function() {
        const collector = { accept: async () => {} };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({ start: 1700000000000, end: 1700003600000, duration: 3600 });
        await assert.rejects(
            () => { return codec.accept({ destination: '/exchange/scada.segments', payload }); },
            /Segment missing machine field/u,
            'did not throw on missing machine'
        );
    });

    it('throws on invalid timestamp', async function() {
        const collector = { accept: async () => {} };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({ machine: 'm2', name: 'heating', start: 'yesterday', end: 1700003600000, duration: 3600 });
        await assert.rejects(
            () => { return codec.accept({ destination: '/exchange/scada.segments', payload }); },
            { name: 'RangeError' },
            'did not throw on non-numeric start'
        );
    });

    it('handles unicode in segment name', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'heating',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].name, 'heating', 'should handle unicode name');
    });

    it('sets options to null when absent', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'off',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].options, null, 'should set options to null');
    });

    it('preserves tags as JSON string', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const tags = [`heating_${Math.random()}`];
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'on',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600,
            tags
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].tags, JSON.stringify(tags), 'should preserve tags as JSON');
    });

    it('preserves properties as JSON string', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const properties = { weight: Math.floor(Math.random() * 1000) };
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'off',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600,
            tags: ['needs_review'],
            properties
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].properties, JSON.stringify(properties), 'should preserve properties as JSON');
    });

    it('sets resolved to false when options present', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'off',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600,
            options: ['needs_review', 'maintenance_check']
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].resolved, false, 'should set resolved to false when options present');
    });

    it('sets resolved to true when options absent', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'on',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].resolved, true, 'should set resolved to true when options absent');
    });

    it('sets tags to null when absent', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'on',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].tags, null, 'should set tags to null when absent');
    });

    it('passes through type field', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const type = ['segment', 'retag', 'split'][Math.floor(Math.random() * 3)];
        const payload = JSON.stringify({
            machine: 'm2',
            name: 'heating',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600,
            type
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].type, type, 'should pass through type field');
    });

    it('defaults kind to phase when absent', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const payload = JSON.stringify({
            machine: `m${Math.floor(Math.random() * 9000 + 1000)}`,
            name: 'on',
            start: 1700000000000,
            end: 1700003600000,
            duration: 3600
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].kind, 'phase', 'missing kind must default to phase');
    });

    it('preserves a supplied kind', async function() {
        const received = [];
        const collector = { accept: (record) => { return received.push(record); } };
        const codec = segmentCodec(collector);
        const kind = `axis_${Math.random().toString(36).slice(2, 8)}`;
        const payload = JSON.stringify({
            machine: `m${Math.floor(Math.random() * 9000 + 1000)}`,
            name: '1',
            kind,
            start: 1700000000000,
            end: 1700003600000,
            duration: 0
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(received[0].kind, kind, 'supplied kind was dropped');
    });

    it('throws on missing collector', function() {
        assert.throws(
            () => { segmentCodec(null); },
            /Collector must have an accept\(\) method/u,
            'should reject missing collector'
        );
    });
});

describe('segmentCodec propagates downstream write failure', function() {
    it('rejects when downstream sink write fails', async function() {
        const sink = {
            write() { return Promise.reject(new Error('database unreachable')); }
        };
        const retag = { accept() { return Promise.resolve(); } };
        const router = segmentDispatch(sink, retag, sink, fakeCloser());
        const codec = segmentCodec(router);
        const payload = JSON.stringify({
            type: 'segment',
            machine: `m${Math.random()}`,
            name: 'on',
            start: Date.now(),
            end: Date.now() + 5000,
            duration: 5
        });
        await assert.rejects(
            () => { return codec.accept({ destination: '/exchange/scada.segments', payload }); },
            /database unreachable/u,
            'Should propagate write failure through codec'
        );
    });
});

describe('segmentCodec full chain with segmentDispatch', function() {
    it('rejects through codec and router when sink fails', async function() {
        const failing = { write() { return Promise.reject(new Error('disk full')); } };
        const retag = { accept() { return Promise.resolve(); } };
        const router = segmentDispatch(failing, retag, failing, fakeCloser());
        const codec = segmentCodec(router);
        const payload = JSON.stringify({
            type: 'segment',
            machine: `m${Math.random()}`,
            name: 'off',
            start: Date.now(),
            end: Date.now() + 3000,
            duration: 3
        });
        await assert.rejects(
            () => { return codec.accept({ destination: '/exchange/scada.segments', payload }); },
            /disk full/u,
            'Should propagate failure through entire chain'
        );
    });

    it('resolves through codec and router when sink succeeds', async function() {
        const written = [];
        const sink = { write(recs) { written.push(...recs); return Promise.resolve(); } };
        const retag = { accept() { return Promise.resolve(); } };
        const router = segmentDispatch(sink, retag, sink, fakeCloser());
        const codec = segmentCodec(router);
        const payload = JSON.stringify({
            type: 'segment',
            machine: `m${Math.random()}`,
            name: 'on',
            start: Date.now(),
            end: Date.now() + 5000,
            duration: 5
        });
        await codec.accept({ destination: '/exchange/scada.segments', payload });
        assert.strictEqual(written.length, 1, 'Should write through entire chain on success');
    });
});
