import assert from 'node:assert/strict';
import pg from 'pg';
import { GenericContainer,Wait } from 'testcontainers';
import { operationJournalDDL, pgOperationAcceptance, operationReceipt } from '@yarkivaev/scada/streams';

describe('operation stream receipt in PostgreSQL',function () {
    this.timeout(120000);
    let container;
    let pool;
    const scope={domain:'samples',sourceId:'plant',incarnation:'run',epoch:1};
    const packet={domain:'samples',sourceId:'plant',incarnation:'run',commandId:'alpha',revision:2,eventId:'plant/run/2',
        changes:[{op:'delete',machine:'one',key:'a'},{op:'delete',machine:'one',key:'b'}]};
    before(async()=>{
        container=await new GenericContainer('postgres:16-alpine')
            .withEnvironment({POSTGRES_PASSWORD:'test'}).withExposedPorts(5432)
            .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections',2)).start();
        pool=new pg.Pool({host:container.getHost(),port:container.getMappedPort(5432),user:'postgres',password:'test'});
        await pool.query(operationJournalDDL);
        await pool.query("INSERT INTO operation_delivery_heads VALUES ('plant','samples','run',1,1)");
        await pool.query('CREATE TABLE effects(id text PRIMARY KEY)');
    });
    after(async()=>{ await pool?.end();await container?.stop(); });
    it('rolls back a torn batch, races two deliveries, and fences an old owner',async()=>{
        const torn=pgOperationAcceptance({pool,async project(db){
            await db.query("INSERT INTO effects VALUES ('a')");
            throw new Error('interrupted');
        }});
        await assert.rejects(torn(packet,scope),/interrupted/u);
        const accept=pgOperationAcceptance({pool,async project(db,event){
            await db.query('INSERT INTO effects SELECT unnest($1::text[])',[event.changes.map(change=>{ return change.key; })]);
        }});
        const receipt=operationReceipt(packet);
        assert.deepEqual(await Promise.all([accept(packet,scope),accept(packet,scope)]),[receipt,receipt]);
        assert.equal((await pool.query('SELECT * FROM effects')).rowCount,2);
        await assert.rejects(accept({...packet,changes:packet.changes.slice(1)},scope),/CONFLICT/u);
        await pool.query('UPDATE operation_delivery_heads SET epoch=2');
        await assert.rejects(accept(packet,scope),/FENCED/u);
        assert.deepEqual(await accept(packet,{...scope,epoch:2}),receipt);
    });
});
