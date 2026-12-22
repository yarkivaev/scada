/**
 * STOMP-backed timeline write port for one machine.
 *
 * @param {object} decisions - userDecisions with publish(machine, start, tags, properties, audit)
 * @param {string} machineId - machine identifier
 * @returns {object} timeline write port with retag and respond
 *
 * @example
 *   const stomp = stompTimeline(decisions, 'm1');
 *   await stomp.retag(new Date(), ['on'], {}, audit);
 */
export default function stompTimeline(decisions, machineId) {
    return {
        async retag(start, tags, properties, audit, reference) {
            await decisions.publish(machineId,start,tags,properties,reference ? {...audit,phase:reference} : audit);
        },
        async respond(start, tags, properties, audit, reference) {
            await decisions.publish(machineId,start,tags,properties,reference ? {...audit,phase:reference} : audit);
        },
        async respondSplit(start, splits, audit) {
            await decisions.publishSplit(machineId, start, splits, audit);
        }
    };
}
