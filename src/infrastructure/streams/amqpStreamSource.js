import { createHash } from 'node:crypto';
import amqpSession from './amqpSource/session.js';
import budgetAccept from './budgetAccept.js';

function anchor(message) {
    const offset=Number(message.properties?.headers?.['x-stream-offset']);
    if (!Number.isSafeInteger(offset) || offset<0) { throw new Error('Invalid Stream offset'); }
    const digest=createHash('sha256')
        .update(JSON.stringify([message.fields.routingKey ?? '',message.properties.messageId ?? null]))
        .update(message.content).digest('hex');
    return {offset,digest};
}

function same(a,b) { return a?.offset===b?.offset && a?.digest===b?.digest; }

function validateCursor(cursor) {
    if (cursor!==null && (!Number.isSafeInteger(cursor?.offset) || cursor.offset<0 ||
        !/^[a-f0-9]{64}$/u.test(cursor.digest))) { throw new Error('Invalid Stream checkpoint'); }
}

function settle(entry,value) {
    if (entry.disposition===undefined) { entry.disposition=value;entry.resolve(); }
}

function cancelPending(state) {
    for (const entry of state.entries) { settle(entry,'retry'); }
}

function fail(state,error) {
    if (state.failed) { return; }
    state.failed=true;
    cancelPending(state);
    state.report(error);
    // Closing a stream consumer causes its replacement to read the durable anchor again.
    void state.channel.close().catch(state.report);
}

function acknowledge(state,completed) {
    state.entries.splice(0,completed.length);
    state.bytes-=completed.reduce((sum,entry)=>{ return sum+entry.message.content.length; },0);
    if (state.closed || state.failed) { return; }
    for (const entry of completed) { state.channel.ack(entry.message); }
}

async function commitReady(state) {
    if (state.failed || state.closed) { return; }
    const completed=[];
    while (state.entries[completed.length]?.accepted) { completed.push(state.entries[completed.length]); }
    if (!completed.length) { return; }
    const next=completed.at(-1).anchor;
    await state.checkpoint.commit(state.cursor,next);
    // Only the serialized flush chain mutates the committed cursor.
    // eslint-disable-next-line require-atomic-updates
    state.cursor=next;
    acknowledge(state,completed);
}

function flush(state) {
    state.flushing=state.flushing.then(()=>{ return commitReady(state); }).catch(error=>{ fail(state,error); });
    return state.flushing;
}

function disposition(state,entry) {
    return {content:entry.message.content,fields:entry.message.fields,properties:entry.message.properties,
        active(){ return !state.failed && !state.closed && entry.disposition===undefined; },
        ack(){ settle(entry,'accepted'); },
        reject(requeue=true){ settle(entry,requeue?'retry':'discard'); }};
}

async function processEntry(state,entry,collector,options) {
    try {
        await budgetAccept(collector,disposition(state,entry),entry.message.content.length,options);
        if (options.ackMode==='manual' && entry.disposition===undefined) { await entry.settled; }
        if (entry.disposition==='retry') {
            throw new Error('Stream delivery was not accepted');
        }
    } catch (error) {
        if (entry.disposition!=='discard') { fail(state,error); return; }
        state.report(error);
    }
    entry.accepted=true;
    await flush(state);
}

function checkAnchor(state,message,point) {
    if (!state.needsAnchor) { return false; }
    if (!same(point,state.cursor)) { throw new Error('Stream checkpoint no longer available or changed'); }
    state.needsAnchor=false;
    state.last=point.offset;
    state.channel.ack(message);
    return true;
}

function pendingEntry(message,point) {
    let resolve;
    const settled=new Promise(done=>{ resolve=done; });
    return {message,anchor:point,settled,resolve};
}

function queueEntry(state,message,options) {
    if (!message) { throw new Error('Stream subscription cancelled'); }
    const point=anchor(message);
    if (checkAnchor(state,message,point)) { return null; }
    if (state.last!==null && point.offset<=state.last) { throw new Error('Non-increasing Stream offset'); }
    if (state.last===null && Number.isSafeInteger(options.initialOffset) && point.offset!==options.initialOffset) {
        throw new Error('Initial Stream offset is unavailable');
    }
    if (message.content.length>options.maxMessageBytes || state.bytes+message.content.length>options.maxPendingBytes) {
        throw new Error('Stream message capacity exceeded');
    }
    Object.assign(state,{bytes:state.bytes+message.content.length,last:point.offset});
    const entry=pendingEntry(message,point);
    state.entries.push(entry);
    return entry;
}

function receive(state,collector,options,pending) {
    return message=>{
        if (state.failed || state.closed) { return Promise.resolve(); }
        try {
            const entry=queueEntry(state,message,options);
            if (!entry) { return Promise.resolve(); }
            const work=processEntry(state,entry,collector,options);
            pending.add(work);
            return work.finally(()=>{ pending.delete(work); });
        } catch (error) {
            fail(state,error);
            return Promise.resolve();
        }
    };
}

async function subscribe(channel,queue,collector,settings,pending) {
    const cursor=await settings.streamCursor.load();
    validateCursor(cursor);
    const state={channel,checkpoint:settings.streamCursor,cursor,needsAnchor:cursor!==null,
        last:null,entries:[],bytes:0,flushing:Promise.resolve(),report:settings.onError??settings.report??(error=>{
            process.stderr.write(`Stream delivery failed: ${error.message}\n`);
        })};
    function closed() { state.closed=true;cancelPending(state); }
    channel.on('close',closed);
    channel.on('error',closed);
    settings.onSession?.(state);
    await channel.checkQueue(queue);
    await channel.prefetch(settings.prefetch);
    const result=await channel.consume(queue,receive(state,collector,settings,pending),{
        noAck:false,arguments:{'x-stream-offset':cursor?.offset??settings.initialOffset},
        ...(settings.consumerTag && {consumerTag:settings.consumerTag})
    });
    // Subscription readiness only follows the broker response on this channel.
    // eslint-disable-next-line require-atomic-updates
    state.ready=true;
    return result.consumerTag;
}

/** Durable, non-destructive consumption of an existing Stream. Legacy queue consumers remain unchanged. */
export default function amqpStreamSource(url,queue,collector,options={}) {
    const settings={prefetch:32,maxMessageBytes:1048576,initialOffset:'first',...options};
    settings.maxPendingBytes??=settings.prefetch*settings.maxMessageBytes;
    if (!queue || typeof collector?.accept!=='function' || typeof settings.streamCursor?.load!=='function' ||
        typeof settings.streamCursor?.commit!=='function' || (settings.initialOffset!=='first' &&
        !(Number.isSafeInteger(settings.initialOffset) && settings.initialOffset>=0)) ||
        !Number.isSafeInteger(settings.prefetch) || settings.prefetch<1 ||
        !Number.isSafeInteger(settings.maxMessageBytes) || settings.maxMessageBytes<1 ||
        !Number.isSafeInteger(settings.maxPendingBytes) || settings.maxPendingBytes<1) {
        throw new TypeError('Invalid Stream subscription settings');
    }
    const pending=new Set();
    let current;
    settings.onSession=state=>{ current=state; };
    const session=amqpSession(url,channel=>{ return subscribe(channel,queue,collector,settings,pending); },{
        ...settings,drain(){ return Promise.all([...pending]); },requeueOnStop:true
    });
    return {...session,
        fail(error){ if (current) { fail(current,error); } },
        health(){ return {state:current?.ready&&!current.closed&&!current.failed?'running':'degraded',reason:null}; }
    };
}
