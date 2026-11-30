import readDocumentFile, { selectDeploymentPhase } from './readDocumentFile.js';
import resolveDeploymentRouting from './deploymentRouting.js';

function fileSelection(file) {
    if (file instanceof URL) {
        return { path: file, phase: file.hash ? decodeURIComponent(file.hash.slice(1)) : undefined };
    }
    const fragment = file.lastIndexOf('#');
    return fragment < 0 ? { path: file } : { path: file.slice(0, fragment), phase: file.slice(fragment + 1) };
}

/** A deployment document can declare its phase policy and be opened as path#phase. */
export default function readDeploymentDocument(file, parse) {
    const { path, phase } = fileSelection(file);
    const { deploymentPhase: policy, ...document } = resolveDeploymentRouting(readDocumentFile(path, parse));
    if (policy === undefined) {
        if (phase !== undefined) { throw new TypeError('Deployment phase policy is missing'); }
        return document;
    }
    if (typeof policy?.section !== 'string' || typeof policy.selection !== 'string'
        || !Array.isArray(policy.fields) || !policy.fields.length
        || policy.fields.some((field) => { return typeof field !== 'string'; })) {
        throw new TypeError('Invalid deployment phase policy');
    }
    return selectDeploymentPhase(phase === undefined ? document : { ...document, [policy.selection]: phase }, policy);
}
