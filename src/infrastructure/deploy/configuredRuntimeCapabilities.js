import deploymentTemplate, { deploymentCondition } from './deploymentTemplate.js';
import verifyRuntimeCapabilities from './verifyRuntimeCapabilities.js';

/** Check declared runtime roles only when the corresponding release feature is enabled. */
export default function configuredRuntimeCapabilities(policy) {
    return function preflight(plan, execute) {
        if (!deploymentCondition(policy.feature, plan)) { return; }
        const { images, protocol } = deploymentTemplate(policy.selection, plan);
        verifyRuntimeCapabilities({
            candidates: Object.entries(policy.roles).map(([role, command]) => { return { role, image: images[role], ...command }; }),
            required: [protocol], match: policy.match, subject: policy.subject, mismatch: policy.mismatch
        }, execute);
    };
}
