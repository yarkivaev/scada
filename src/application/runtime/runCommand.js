/** Write a command result and preserve the exit status of a failed subprocess. */
export default async function runCommand(command) {
    try {
        const output = await command();
        if (output) { process.stdout.write(output); }
    } catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = error.status || 1;
    }
}
