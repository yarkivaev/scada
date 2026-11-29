function exitOnFailure(message, reason) {
    console.error(message, reason); // eslint-disable-line no-console
    process.exit(1);
}

/** Keep process failures fatal after an asynchronous service has started. */
export default async function runService(name, start) {
    process.on('unhandledRejection', (reason) => { exitOnFailure('Unhandled rejection:', reason); });
    try {
        await start();
    } catch (error) {
        exitOnFailure(`Failed to start ${name}:`, error);
    }
}
