import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mdmeshPasswordHash } from './bootstrapMdmeshCredentials.js';

/** Restore the declared native administrator before its release job runs. */
export default function adminReconciliation(plan, kube, policy) {
    if (!plan.values.admin) { return; }
    const { password } = plan.values.admin;
    const hash = mdmeshPasswordHash(password);
    const data = { ADMIN_PASSWORD: Buffer.from(password).toString('base64'), ADMIN_PASSWORD_HASH: Buffer.from(hash).toString('base64') };
    const directory = mkdtempSync(path.join(tmpdir(), 'hmi-admin-'));
    try {
        const file = path.join(directory, 'patch.json');
        writeFileSync(file, JSON.stringify({ data }), { mode: 0o600 });
        kube(['patch', 'secret', plan.values.secret, '--type=merge', `--patch-file=${file}`]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
    kube(['delete', 'job', '-l', policy.selector, '--ignore-not-found=true', '--wait=true', '--timeout=60s']);
}
