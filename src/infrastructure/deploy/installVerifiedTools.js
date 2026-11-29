import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

async function fetchTool(name, spec, request, fetch) {
    const { url, headers } = request(name, spec);
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(60000) });
    if (!response.ok) { throw new Error(`${name} mirror returned HTTP ${response.status}`); }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== spec.sha256) {
        throw new Error(`${name} mirror checksum mismatch`);
    }
    return bytes;
}

function install(name, spec, bytes, { directory, scratch, execute }) {
    const destination = join(directory, basename(name));
    if (spec.archiveEntry) {
        const archive = join(scratch, 'tool.tar.gz');
        writeFileSync(archive, bytes);
        execute('tar', ['-xzf', archive, '-C', scratch, '--', spec.archiveEntry]);
        copyFileSync(join(scratch, spec.archiveEntry), destination);
    } else {
        writeFileSync(destination, bytes);
    }
    chmodSync(destination, 0o755);
}

/** Install checksum-pinned CI binaries, accepting release pins and mirror credentials from the application. */
export default async function installVerifiedTools(tools, { directory, request, fetch = globalThis.fetch, execute = execFileSync }) {
    const scratch = mkdtempSync(join(tmpdir(), 'scada-deploy-tools-'));
    try {
        mkdirSync(directory, { recursive: true });
        for (const [name, spec] of Object.entries(tools)) {
            // eslint-disable-next-line no-await-in-loop -- the tools use one temporary extraction directory
            const bytes = await fetchTool(name, spec, request, fetch);
            install(name, spec, bytes, { directory, scratch, execute });
        }
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}
