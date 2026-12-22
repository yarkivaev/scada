import assert from 'node:assert/strict';
import amqp from 'amqplib';
import rabbitStreamReplay from '../../../src/infrastructure/streams/rabbitStreamReplay.js';

describe('replay broker mutual TLS',()=>{
    const url='amqps://broker.example:5671/isolated';
    const tls={ca:Buffer.from('issuer'),cert:Buffer.from('reader'),key:Buffer.from('key')};
    let connect;
    let calls;
    beforeEach(()=>{
        connect=amqp.connect;
        calls=[];
        amqp.connect=(address,options)=>{ calls.push({address,options}); throw new Error('captured'); };
    });
    afterEach(()=>{ amqp.connect=connect; });
    it('pins the URL hostname, verifies the server and keeps the client identity outside the URL',async()=>{
        await assert.rejects(rabbitStreamReplay({url,tls},{}),/captured/u);
        assert.deepEqual(calls,[{address:url,options:{...tls,timeout:5000,servername:'broker.example',rejectUnauthorized:true}}]);
    });
    it('refuses plaintext, partial credentials or verification overrides before connecting',async()=>{
        for (const source of [{url:'amqp://broker.example',tls},{url,tls:{...tls,key:null}},
            {url,tls:{...tls,rejectUnauthorized:false}},{url,tls:{...tls,servername:'other.example'}}]) {
            // eslint-disable-next-line no-await-in-loop
            await assert.rejects(rabbitStreamReplay(source,{}),/Invalid replay TLS/u);
        }
        assert.deepEqual(calls,[]);
    });
});
