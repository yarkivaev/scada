/** Permanent broker payload errors can be acknowledged after durable rejection. */
export default async function segmentDelivery(body, consume, refuse, permanentCodes) {
    try {
        return await consume(JSON.parse(body));
    } catch (error) {
        if (!refuse || !(error instanceof SyntaxError || error?.name === 'ZodError' || permanentCodes.has(error?.code))) {
            throw error;
        }
        return await refuse({ body, code: error?.code ?? 'INVALID_SEGMENT_MESSAGE' });
    }
}
