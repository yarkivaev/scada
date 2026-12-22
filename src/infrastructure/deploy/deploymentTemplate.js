function reference(bindings, path, optional = false) {
    if (typeof path !== 'string' || !path.length) { throw new TypeError('Invalid template reference'); }
    let value = bindings;
    for (const key of path.split('.')) {
        if (value === null || value === undefined || !Object.hasOwn(value, key)) {
            if (optional) { return undefined; }
            throw new TypeError(`Unknown template reference ${path}`);
        }
        value = value[key];
    }
    return value;
}

function interpolate(source, bindings) {
    return source.replace(/\{\{(?<path>[\w.-]+)\}\}/gu, (_match, path) => {
        const value = reference(bindings, path);
        if (!['string', 'number', 'boolean'].includes(typeof value)) { throw new TypeError(`Template reference ${path} must be scalar`); }
        return String(value);
    });
}

function directives(bindings, text, render) {
    return {
        $ref(path) { return reference(bindings, path); },
        $string(value) { return String(render(value)); },
        $json(value) { return JSON.stringify(render(value)); },
        $text(value) {
            if (!text) { throw new TypeError('Deployment template requires an asset reader'); }
            return text(render(value));
        }
    };
}

/** Resolve typed references and text placeholders using explicitly supplied bindings. */
export default function deploymentTemplate(template, bindings, { text } = {}) {
    function render(value) {
        if (typeof value === 'string') { return interpolate(value, bindings); }
        if (Array.isArray(value)) { return value.map(render); }
        if (value === null || typeof value !== 'object') { return value; }
        const entries = Object.entries(value);
        const [key, parameter] = entries[0] ?? [];
        const operations = directives(bindings, text, render);
        if (entries.length === 1 && Object.hasOwn(operations, key)) { return operations[key](parameter); }
        return Object.fromEntries(entries.map(([name, item]) => { return [name, render(item)]; }));
    }
    return render(template);
}

/** Check whether a binding enables a declarative deployment item. */
export function deploymentCondition(path, bindings) {
    return Boolean(reference(bindings, path, true));
}

function expandReferences(entry, bindings) {
    if (typeof entry === 'string') { return [deploymentTemplate(entry, bindings)]; }
    if (entry.when && !deploymentCondition(entry.when, bindings)) { return []; }
    const rows = entry.each === undefined ? [bindings] : reference(bindings, entry.each).map((item) => { return { ...bindings, item }; });
    const resources = rows.flatMap((row) => {
        return entry.group ? entry.group.flatMap((child) => { return expandReferences(child, row); }) : deploymentTemplate(entry.resources, row);
    });
    return entry.unique ? [...new Set(resources)] : resources;
}

/** Expand required and conditionally enabled resource references in declared order. */
export function deploymentReferences(entries, bindings) {
    return entries.flatMap((entry) => { return expandReferences(entry, bindings); });
}
