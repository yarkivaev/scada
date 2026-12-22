import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageApplicationLock, verifyApplicationLock } from './applicationBundleLock.js';

const NPM_SAFETY_FLAGS = ['--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];

function stageSources(source, destination, stage, policy) {
    policy.requiredPaths.forEach((entry) => {
        if (!existsSync(path.join(source, entry))) {
            throw new Error(`Application bundle requires ${entry}`);
        }
    });
    const sourceArchive = path.join(stage, 'sources.tar');
    const excludes = policy.excludePatterns.map((pattern) => { return `--exclude=${pattern}`; });
    const env = { ...process.env, COPYFILE_DISABLE: '1' };
    execFileSync('tar', ['-C', source, ...excludes, '-cf', sourceArchive, ...policy.sourcePaths], { env, stdio: 'inherit' });
    execFileSync('tar', ['-C', destination, '-xf', sourceArchive], { env, stdio: 'inherit' });
}

function installDependencies(source, destination, policy) {
    stageApplicationLock(source, destination, policy);
    const options = { cwd: destination, stdio: 'inherit' };
    execFileSync('npm', ['install', '--package-lock-only', '--offline', ...NPM_SAFETY_FLAGS], options);
    verifyApplicationLock(source, destination, policy.excludedDependencies);
    execFileSync('npm', ['ci', '--no-bin-links', ...NPM_SAFETY_FLAGS], options);
    rmSync(path.join(destination, 'package-lock.json'));
    rmSync(path.join(destination, 'node_modules', '.package-lock.json'), { force: true });
}

function createArchive(destination, stage, output) {
    const archive = path.join(stage, 'application.tar.gz');
    const archiveTool = fileURLToPath(new URL('./archiveApplication.py', import.meta.url));
    execFileSync('python3', [archiveTool, destination, archive], { stdio: 'inherit' });
    const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
    mkdirSync(path.dirname(output), { recursive: true });
    copyFileSync(archive, output);
    writeFileSync(`${output}.sha256`, `${digest}\n`);
}

function packageApplication(source, output, policy, extraSource) {
    const stage = mkdtempSync(path.join(tmpdir(), 'scada-application-'));
    const destination = path.join(stage, 'app');
    try {
        mkdirSync(destination);
        stageSources(source, destination, stage, policy);
        installDependencies(source, destination, policy);
        if (extraSource) { copyFileSync(extraSource, path.join(destination, policy.extraFile)); }
        createArchive(destination, stage, output);
    } finally {
        rmSync(stage, { recursive: true, force: true });
    }
}

const [source, output, policyFile, extraSource] = process.argv.slice(2);
if (!source || !output || !policyFile) {
    throw new Error('Usage: packageApplication.js SOURCE OUTPUT_TAR_GZ POLICY_JSON [EXTRA_FILE]');
}
const policy = JSON.parse(readFileSync(policyFile, 'utf8'));
packageApplication(source, output, policy, extraSource);
