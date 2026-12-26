import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensure } from './guards.js';

async function checksum(path) {
    ensure((await lstat(path)).isFile(), 'InvalidArchive');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) { hash.update(chunk); }
    return hash.digest('hex');
}

export async function verifyBackup(backup, directory = '/backup') {
    const file = join(directory, 'complete');
    ensure(await checksum(file) === backup.sha256, 'InvalidManifest');
    const contents = await readFile(file, 'utf8');
    const roles = await checksum(join(directory, 'roles.sql'));
    const dump = await checksum(join(directory, 'scada.dump'));
    ensure(contents === `${roles}  roles.sql\n${dump}  scada.dump\n` &&
        createHash('sha256').update(contents).digest('hex') === backup.sha256, 'InvalidArchive');
}
