import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('queue control mutual TLS', () => {
    it('uses the provisioned certificate identity for commands and rejects certificates outside the ACL', async () => {
        const { queueServer, queueClient } = await import('../../../src/infrastructure/management/queueTransport.js');
        const folder = await mkdtemp(join(tmpdir(), 'queue-control-test-'));
        const certificate = join(folder, 'cert.pem');
        const privateKey = join(folder, 'key.pem');
        let listener;
        try {
            execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
                '-days', '1', '-out', certificate, '-keyout', privateKey], { stdio: 'ignore' });
            const [cert, key] = await Promise.all([readFile(certificate), readFile(privateKey)]);
            const fingerprint = new X509Certificate(cert).fingerprint256;
            const tls = { cert, key, ca: cert };
            const acl = { [fingerprint]: { actor: 'personal-account', role: 'approve' } };
            listener = await queueServer(async (command, user) => { return { action: command.action, ...user }; },
                { host: '127.0.0.1', port: 0, tls, acl });
            const url = `https://localhost:${listener.server.address().port}`;
            const send = queueClient(url, tls);
            assert.deepEqual(await send({ action: 'approve' }), { action: 'approve', actor: 'personal-account', role: 'approve' });
            delete acl[fingerprint];
            await assert.rejects(send({ action: 'approve' }), /403/u);
        } finally {
            if (listener) { await listener.stop(); }
            await rm(folder, { recursive: true, force: true });
        }
    });
});
