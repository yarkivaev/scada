// Applications may explicitly bind their existing consumer entry points to production Streams.
// Separate processes own separate checkpoint instances; queue-based behavior is the default.
let configured={amqp:new Map(),stomp:new Map()};

export function configureStreamSubscriptions({amqp=[],stomp=[]}) {
    function index(rows) {
        const result=new Map();
        for (const {source,queue,options,url} of rows) {
            if (!source || !queue || result.has(source) || typeof options?.streamCursor?.load!=='function' ||
                typeof options.streamCursor.commit!=='function') { throw new Error('Invalid Stream subscription mapping'); }
            result.set(source,{queue,options,url});
        }
        return result;
    }
    configured={amqp:index(amqp),stomp:index(stomp)};
}

export function streamSubscription(protocol,source) {
    return configured[protocol].get(source);
}
