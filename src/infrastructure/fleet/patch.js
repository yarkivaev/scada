import { ready as available } from '@yarkivaev/fleet/kubernetes';
import { tune, validateImages } from './resources.js';

export function ready(resource, disabled = false) {
    if (resource.kind !== 'DaemonSet' && Boolean(disabled) !== (resource.spec.replicas === 0)) { return false; }
    try { return available({ ...resource, kind: resource.kind ?? 'Deployment' }); }
    catch (error) { throw Object.assign(new Error('ProgressDeadlineExceeded', { cause: error }), { code: 'ProgressDeadlineExceeded' }); }
}

function patchVolume(pod, secret, replace) {
        const index = pod.volumes.findIndex(row => { return row.name === 'catalog'});
        if (index < 0 || !pod.volumes[index].secret?.secretName) { throw new Error('Missing catalog volume'); }
        if (pod.volumes[index].secret.secretName !== secret) { replace(`volumes/${index}/secret/secretName`, secret); }
}

function reconcileImages(pod, field, images, resources, patch) {
    const containers = pod[field] ?? [];
    if (!containers.length && field === 'initContainers' && images === undefined) { return; }
    validateImages(images);
    if (containers.length !== Object.keys(images).length) { throw new Error('Unexpected container count'); }
    for (const [name, image] of Object.entries(images)) {
        const index = containers.findIndex(row => { return row.name === name; });
        if (index < 0) { throw new Error('Missing container'); }
        if (resources) { tune(containers[index], resources[name], index, patch); }
        if (containers[index].image !== image) {
            patch.push({ op: 'replace', path: `/spec/template/spec/${field}/${index}/image`, value: image });
        }
    }
}

export function change(resource, workload, secret) {
    const pod = resource.spec.template.spec;
    const patch = [];
    function replace(path, value) { patch.push({ op: 'replace', path: `/spec/template/spec/${path}`, value }); }
    reconcileImages(pod, 'containers', workload.images, workload.resources, patch);
    reconcileImages(pod, 'initContainers', workload.initImages, undefined, patch);
    if (secret) { patchVolume(pod, secret, replace); }
    if (!patch.length) { return null; }
    return [{ op: 'test', path: '/metadata/resourceVersion', value: resource.metadata.resourceVersion }, ...patch];
}
