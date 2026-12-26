import { access } from './bootstrap.js';
import { grants } from './lifecycle.js';

function attributes(namespace, rule) {
    const [group] = rule.apiGroups;
    return rule.resources.flatMap(resource => {
        return rule.verbs.flatMap(verb => {
            return (rule.resourceNames ?? [undefined]).map(name => {
                return { namespace, group, resource, verb, name };
            });
        });
    });
}

async function denied(request, row) {
    const result = await request('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', 'POST', {
        apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: row }
    });
    return result.status?.allowed === true && !result.status.denied ? null :
        [row.verb, row.namespace, row.resource, row.name].filter(Boolean).join('/');
}

// Derive the review from the same rules as enrollment. Never cache a grant across passes.
export function authorized(local, request) {
    return { ...local, async inspect(desired, node) {
        const roles = access(desired.nodes[node], grants(desired.lifecycle?.[node]).extra);
        const checks = roles.filter(item => { return item.kind === 'Role'; }).flatMap(role => {
            return role.rules.flatMap(rule => { return attributes(role.metadata.namespace, rule); });
        });
        for (let index = 0; index < checks.length; index += 8) {
            // eslint-disable-next-line no-await-in-loop -- bound API concurrency
            const results = await Promise.all(checks.slice(index, index + 8).map(row => { return denied(request, row); }));
            const missing = results.find(Boolean);
            if (missing) { return { denied: missing }; }
        }
        return local.inspect(desired, node);
    } };
}
