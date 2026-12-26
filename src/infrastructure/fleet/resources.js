import { isDeepStrictEqual } from 'node:util';

function validate(section, values) {
    if (!['requests', 'limits'].includes(section)) { throw new Error('Unexpected resource section'); }
    for (const [key, value] of Object.entries(values)) {
        const pattern = key === 'cpu' ? /^[1-9]\d*m?$/u : /^[1-9]\d*(?:Mi|Gi)$/u;
        if (!['cpu', 'memory'].includes(key) || !pattern.test(value)) { throw new Error('Invalid CPU or memory quantity'); }
    }
}

export function validateImages(images) {
    if (!images || typeof images !== 'object' || Array.isArray(images) || !Object.keys(images).length ||
        Object.entries(images).some(([name, image]) => {
            return !/^[a-z0-9-]+$/u.test(name) || typeof image !== 'string' ||
                !/^[a-z0-9][a-z0-9._-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)*(?::[A-Za-z0-9_.-]+)?@sha256:[a-f0-9]{64}$/u.test(image);
        })) {
        throw new Error('Invalid container or unpinned image');
    }
}

function validateContainers(images, initImages) {
    validateImages(images);
    if (initImages !== undefined) {
        validateImages(initImages);
        if (Object.keys(initImages).some(name => { return Object.hasOwn(images, name); })) {
            throw new Error('Duplicate container name');
        }
    }
}

export function workload([key, declaration]) {
    const { $resources: resources, $disabled: disabled, $initImages: initImages, ...images } = declaration;
    validateContainers(images, initImages);
    if (!/^[a-z0-9][a-z0-9-]*\/(?:Deployment|DaemonSet|StatefulSet)\/[a-z0-9-]+$/u.test(key)) {
        throw new Error(`Invalid workload or unpinned image ${key}`);
    }
    for (const [container, sections] of Object.entries(resources ?? {})) {
        if (!Object.hasOwn(images, container)) { throw new Error('Undeclared container'); }
        for (const [section, values] of Object.entries(sections)) { validate(section, values); }
    }
    if (disabled !== undefined && typeof disabled !== 'boolean') { throw new Error('Expected boolean $disabled'); }
    return { key, images, resources, disabled, ...(initImages && { initImages }) };
}

function canonical(name, value) {
    if (name === 'cpu') { return /^\d+000m$/u.test(value) ? String(parseInt(value, 10) / 1000) : String(value); }
    const mib = parseInt(value, 10);
    return value.endsWith('Mi') && mib % 1024 === 0 ? `${mib / 1024}Gi` : value;
}

export function tune(container, policy, index, patch) {
    if (!policy) { return; }
    const value = structuredClone(container.resources ?? {});
    for (const [section, fields] of Object.entries(policy)) {
        value[section] ??= {};
        for (const [name, quantity] of Object.entries(fields)) { value[section][name] = canonical(name, quantity); }
    }
    if (!isDeepStrictEqual(value, container.resources)) {
        patch.push({ op: 'add', path: `/spec/template/spec/containers/${index}/resources`, value });
    }
}
