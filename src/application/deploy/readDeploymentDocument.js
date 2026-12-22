import readDocumentFile, { selectDeploymentPhase } from './readDocumentFile.js';
import readDocument from './readDocument.js';
import resolveDeploymentRouting from './deploymentRouting.js';
import { resolveHistoryPlacement } from './historyPlacement.js';
import { normalizeWorkloadDeclarations } from './workloadDeclarations.js';
import { readProcessingProfiles } from './namedProcessing.js';

function fileSelection(file) {
    if (file instanceof URL) {
        return { path: file, phase: file.hash ? decodeURIComponent(file.hash.slice(1)) : undefined };
    }
    const fragment = file.lastIndexOf('#');
    return fragment < 0 ? { path: file } : { path: file.slice(0, fragment), phase: file.slice(fragment + 1) };
}

function controlFragments(document, load, parse) {
    const { fragments, ...controlPlane } = document.controlPlane ?? {};
    if (fragments === undefined) { return document; }
    if (!Array.isArray(fragments) || fragments.some((name) => { return typeof name !== 'string' || !name.trim(); })) {
        throw new TypeError('Control plane fragments must be paths');
    }
    for (const name of fragments) {
        const fragment = parse(load(name), load);
        const section = fragment?.controlPlane;
        if (Object.keys(fragment ?? {}).length !== 1 || !section || typeof section !== 'object' || Array.isArray(section)) {
            throw new TypeError(`Control plane fragment ${name} must declare controlPlane`);
        }
        for (const [key, value] of Object.entries(section)) {
            if (key === 'fragments' || Object.hasOwn(controlPlane, key)) {
                throw new TypeError(`Duplicate control plane key ${key} in ${name}`);
            }
            Object.defineProperty(controlPlane, key, { value, enumerable: true, configurable: true, writable: true });
        }
    }
    return { ...document, controlPlane };
}

/** A deployment document can declare its phase policy and be opened as path#phase. */
export default function readDeploymentDocument(file, parse = readDocument) {
    const { path, phase } = fileSelection(file);
    const loaded = readDocumentFile(path, (text, load) => {
        const document = controlFragments(parse(text, load), load, parse);
        return readProcessingProfiles(normalizeWorkloadDeclarations(document), load, parse);
    });
    const { deploymentPhase: policy, ...document } = resolveDeploymentRouting(loaded);
    if (policy === undefined) {
        if (phase !== undefined) { throw new TypeError('Deployment phase policy is missing'); }
        return resolveHistoryPlacement(document);
    }
    if (typeof policy?.section !== 'string' || typeof policy.selection !== 'string'
        || !Array.isArray(policy.fields) || !policy.fields.length
        || policy.fields.some((field) => { return typeof field !== 'string'; })) {
        throw new TypeError('Invalid deployment phase policy');
    }
    return resolveHistoryPlacement(selectDeploymentPhase(phase === undefined ? document : { ...document, [policy.selection]: phase }, policy));
}
