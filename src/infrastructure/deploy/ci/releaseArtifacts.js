import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function gitOutput(args, cwd) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function fetchRevision(remote, ref, cwd) {
    execFileSync('git', ['fetch', '--quiet', '--', remote, ref], { cwd, stdio: 'inherit' });
    return gitOutput(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], cwd);
}

export function checkoutRevision(cwd) {
    return gitOutput(['rev-parse', '--verify', 'HEAD^{commit}'], cwd);
}

export function branchRevision(remote, branch, cwd) {
    return fetchRevision(remote, `refs/heads/${branch}`, cwd);
}

export function tagRevision(remote, tag, cwd) {
    const ref = `refs/tags/${tag}`;
    execFileSync('git', ['fetch', '--quiet', '--', remote, `${ref}:${ref}`], { cwd, stdio: 'inherit' });
    return gitOutput(['rev-parse', '--verify', `${ref}^{commit}`], cwd);
}

export function requireCurrentReleaseRevision(expected, checkout, current) {
    if (checkout !== expected) { throw new Error('Release checkout differs from the tested CI revision'); }
    if (current !== checkout) { throw new Error('Release is superseded by a newer branch revision'); }
    return checkout;
}

export function stableImageTag(image, repository, tagPrefix = '') {
    const prefix = `${repository}:`;
    const version = image.slice(prefix.length);
    if (!image.startsWith(prefix) || !/^\d+\.\d+\.\d+$/u.test(version)) {
        throw new Error('Expected a stable image from the configured registry repository');
    }
    return `${tagPrefix}${version}`;
}

export function verifyReleaseArtifact({ remote, tag, checkout, image, verifyRevision, waitForImage }) {
    const revision = tagRevision(remote, tag);
    if (revision !== checkout) { verifyRevision(revision); }
    waitForImage(image);
}

export async function downloadReleaseArtifact(url, destination, { headers, timeout = 60000 } = {}) {
    const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (!response.ok) { throw new Error(`Release artifact returned HTTP ${response.status}`); }
    const bytes = Buffer.from(await response.arrayBuffer());
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
}
