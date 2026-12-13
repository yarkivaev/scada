export function processingError(code, message) {
    return Object.assign(new Error(message), { code });
}
