import assert from 'node:assert/strict';
import * as streams from '@yarkivaev/scada/streams';

const first = {domain:'samples',sourceId:'station',incarnation:'v1',revision:2,
    commandId:'cmd2',eventId:'station/v1/2',changes:[
        {op:'delete',key:'before',machine:'a'},
        {op:'upsert',key:'after',value:{machine:'b',kind:'sample',occurred_at:'2026-01-01T00:00:00Z',payload:{result:2}}}
    ]};

describe('committed operation packet', () => {
    it('binds the exact ordered changes to the receipt', () => {
        const packet = streams.operationPacket(first);
        assert.deepEqual(packet,first);
        assert.deepEqual(streams.operationReceipt(packet),{
            eventId:first.eventId,revision:2,digest:streams.jsonDigest(first)
        });
        assert.notEqual(streams.operationReceipt({...first,changes:[...first.changes].reverse()}).digest,
            streams.operationReceipt(first).digest);
    });
    it('rejects invalid scope, unknown fields, empty changes and unsafe revisions', () => {
        for (const patch of [{sourceId:'a/b'},{revision:2.5},{revision:0},{revision:2**53},
            {eventId:'other/v1/2'},{extra:1},{changes:[]},{changes:[{...first.changes[0],machine:''}]}]) {
            assert.throws(()=>{return streams.operationPacket({...first,...patch})});
        }
    });
    it('only advances after durable confirmation of the identical packet', async () => {
        const confirmed = [];
        const receipt = streams.operationReceipt(first);
        const ports = {next:async()=>{return first},confirm:async value=>{return confirmed.push(value)}};
        await assert.rejects(streams.relayOperation({...ports,publish:async()=>{return {...receipt,digest:'bad'}}}));
        await assert.rejects(streams.relayOperation({...ports,publish:async()=>{ throw new Error('lost reply'); }}));
        assert.equal(await streams.relayOperation({...ports,next:async()=>{return null}}),null);
        assert.deepEqual(confirmed,[]);
        assert.deepEqual(await streams.relayOperation({...ports,publish:async()=>{return receipt}}),receipt);
        assert.deepEqual(confirmed,[receipt]);
    });
    it('blocks stale authority, gaps, wrong generation and conflicting duplicates', async () => {
        const applied = [];
        const entries = new Map();
        const scope = {domain:'samples',sourceId:'station',incarnation:'v1',epoch:7};
        const state = {...scope,revision:1};
        const tx = {lock:async()=>{return state},receipt:async id=>{return entries.get(id)},
            apply:async (packet,receipt)=>{
                applied.push(packet);entries.set(receipt.eventId,receipt);state.revision=packet.revision;
            }};
        const accept = streams.operationAcceptance({transaction:async action=>{return action(tx)}});
        await assert.rejects(accept(first,{...scope,epoch:6}),/FENCED/u);
        await assert.rejects(accept(first,{...scope,domain:'other'}),/SCOPE/u);
        await assert.rejects(accept({...first,revision:3,eventId:'station/v1/3'},scope),/GAP/u);
        await assert.rejects(accept({...first,revision:1,eventId:'station/v1/1'},scope),/BASELINE/u);
        const receipt = await accept(first,scope);
        assert.deepEqual(await accept(first,scope),receipt);
        await assert.rejects(accept({...first,commandId:'other'},scope),/CONFLICT/u);
        assert.deepEqual(applied,[first]);
    });
});

describe('lossless packet identity',()=>{
    it('rejects payload members silently discarded by validation',()=>{
        const event = structuredClone(first);
        event.changes[1].value.payload = JSON.parse('{"nested":[{"__proto__":1}]}');
        assert.throws(()=>{ streams.operationPacket(event); });
    });
    it('requires the entire event ID to fit the AMQP short string',()=>{
        const valid={...first,sourceId:'a'.repeat(250),eventId:`${'a'.repeat(250)}/v1/2`};
        assert.equal(streams.operationReceipt(valid).eventId.length,255);
        const sourceId='a'.repeat(251);
        const event={...first,sourceId,eventId:`${sourceId}/v1/2`};
        assert.throws(()=>{ streams.operationPacket(event); });
    });
});
