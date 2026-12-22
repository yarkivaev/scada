function validate(accumulated, { start, end, maxBytes, label }) {
    if (typeof accumulated !== 'string') { throw new Error(`${label} accumulator must be a string`); }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || accumulated.length > maxBytes) {
        throw new Error(`${label} frame capacity exceeded`);
    }
    if (typeof start !== 'string' || !start || typeof end !== 'string' || !end) { throw new TypeError('Frame delimiters are required'); }
}

/** Separate delimited frames while preserving incomplete bytes for the next read. */
export default function boundedTextFrames(accumulated, { start, end, maxBytes = 4096, accept, label = 'Serial' }) {
    validate(accumulated, { start, end, maxBytes, label });
    const messages = [];
    let position = 0;
    let open = accumulated.indexOf(start, position);
    while (open >= 0) {
        const close = accumulated.indexOf(end, open + start.length);
        if (close < 0) { break; }
        const frame = accumulated.slice(open, close);
        if (!accept || accept(frame)) { messages.push(frame); }
        position = close + end.length;
        open = accumulated.indexOf(start, position);
    }
    return {
        messages() { return messages; },
        remainder() { return accumulated.slice(position); }
    };
}
