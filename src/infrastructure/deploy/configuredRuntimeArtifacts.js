import { createHash } from 'node:crypto';
import yaml from 'js-yaml';
import { applicationBundle, projectApplicationBundle } from './applicationBundle.js';

const root = '/opt/scada/app';
const runtimeAnnotation = 'scada.io/runtime';
const jvmDefaults = {
    javaClasspath: '/app/scada-stream-processing.jar:/app/profile/*',
    javaMain: 'scada.processing.runtime.ProcessingApp',
    mountPath: '/app/profile/profile.jar',
    subPath: 'profile.jar',
    container: 'supervisor',
    argsPrefix: ['/app/config/application.conf']
};

function commandRules({ services, jobs }, application) {
    const pairs = [['--service', services, application?.services, application?.jobs], ['--job', jobs, application?.jobs, application?.services]];
    const explicit = new Set([...Object.keys(services ?? {}), ...Object.keys(jobs ?? {})]);
    return pairs.flatMap(([kind, aliases, declarations, other]) => {
        const unambiguous = Object.keys(declarations ?? {}).filter((name) => { return !Object.hasOwn(other ?? {}, name); });
        const inferred = unambiguous.flatMap((name) => {
            return [[`bin/${name}.js`, name], [`node_modules/@yarkivaev/scada/src/bin/${name}.js`, name]];
        }).filter(([prefix]) => { return !explicit.has(prefix); });
        return [...Object.entries(aliases ?? {}), ...inferred].map(([prefix, name]) => {
            return { kind, name, match: ['node', ...prefix.split(' ')] };
        });
    }).sort((a, b) => { return b.match.length - a.match.length; });
}

function matches(args, prefix) {
    return prefix.every((value, index) => { return args[index] === value; });
}

function replaceNode(container, image, command) {
    const { securityContext } = container;
    const privileged = securityContext?.privileged === true && securityContext.runAsUser === undefined;
    return { image, command, args: undefined, workingDir: root,
        ...(privileged && { securityContext: { ...securityContext, runAsUser: 0 } }) };
}

function replaceJvm(container, image, { jvmRuntime, jvmCommand }) {
    if (!jvmRuntime) { throw new Error('A JVM runtime must be declared for the selected container'); }
    if (!image) { throw new Error('SCADA_CORE_JVM_IMAGE is required for the selected JVM runtime'); }
    const mounts = container.volumeMounts?.filter(({ name }) => { return name !== jvmRuntime.legacyMount; });
    return { image, command: jvmCommand(), volumeMounts: mounts ?? [],
        mountPath: jvmRuntime.mountPath, subPath: jvmRuntime.subPath,
        env: [{ name: 'SCADA_RUNTIME_PROFILE', value: jvmRuntime.profile }] };
}

function directRuntime(binding, container, { bundle, jvm }, projection) {
    const { service, job, jvm: useJvm, args = [] } = binding;
    const { application, runtimeCommand } = projection;
    const keys = Object.keys(binding).filter((key) => { return key !== 'args'; });
    if (keys.length !== 1 || !['service', 'job', 'jvm'].includes(keys[0])
        || !Array.isArray(args) || args.some((arg) => { return typeof arg !== 'string'; })) {
        throw new TypeError(`Invalid runtime binding for container ${container.name}`);
    }
    if (useJvm === true) {
        const runtime = replaceJvm(container, jvm, projection);
        return Object.hasOwn(binding, 'args') ? { ...runtime, args } : runtime;
    }
    const [name, kind, declarations] = keys[0] === 'service'
        ? [service, '--service', application?.services] : [job, '--job', application?.jobs];
    if (typeof name !== 'string' || (application && !Object.hasOwn(declarations ?? {}, name))) {
        throw new TypeError(`Undeclared application runtime ${name}`);
    }
    return replaceNode(container, bundle.image, runtimeCommand(kind, name, args));
}

function select(container, workload, artifact, projection) {
    const { rules, jvmRuntime, namedJobs, runtimeCommand } = projection;
    const args = [...(container.command ?? []), ...(container.args ?? [])];
    const rule = rules.find(({ match }) => { return matches(args, match); });
    if (rule) { return replaceNode(container, artifact.bundle.image, runtimeCommand(rule.kind, rule.name, args.slice(rule.match.length))); }
    if (jvmRuntime && jvmRuntime.container === container.name && matches(container.args ?? [], jvmRuntime.argsPrefix)) {
        return replaceJvm(container, artifact.jvm, projection);
    }
    const job = namedJobs.find(({ workloads, container: name }) => { return workloads.includes(workload) && name === container.name; });
    return job ? replaceNode(container, artifact.bundle.image, runtimeCommand('--job', job.name)) : undefined;
}

function explicitBindings(metadata, containers) {
    const raw = metadata?.annotations?.[runtimeAnnotation];
    if (raw === undefined) { return new Map(); }
    const bindings = JSON.parse(raw);
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) {
        throw new TypeError('Application runtime annotation must be a map of containers');
    }
    return new Map(Object.entries(bindings).map(([name, binding]) => {
        if (!binding || typeof binding !== 'object' || Array.isArray(binding)
            || !containers.some((container) => { return container.name === name; })) {
            throw new TypeError(`Invalid application runtime binding for container ${name}`);
        }
        return [name, binding];
    }));
}

function cleanupLegacyMount(projected, template, runtime) {
    const { legacyMount, legacyAnnotation } = runtime ?? {};
    const legacyUsed = [...projected.containers, ...projected.initContainers].some((container) => {
        return container.volumeMounts?.some(({ name }) => { return name === legacyMount; });
    });
    if (legacyMount && !legacyUsed) {
        projected.volumes = projected.volumes.filter(({ name }) => { return name !== legacyMount; });
        if (legacyAnnotation && template.metadata?.annotations) { delete template.metadata.annotations[legacyAnnotation]; }
    }
}

function removeRuntimeAnnotation(metadata) {
    delete metadata.annotations[runtimeAnnotation];
    if (!Object.keys(metadata.annotations).length) { delete metadata.annotations; }
}

function projectObject(object, artifact, projection) {
    const template = object?.kind === 'CronJob' ? object.spec?.jobTemplate?.spec?.template : object?.spec?.template;
    const pod = template?.spec;
    if (!pod?.containers) { return false; }
    const bindings = explicitBindings(object.metadata, pod.containers);
    const projected = projectApplicationBundle(pod, artifact.bundle, (container) => {
        if (!bindings.size) { return select(container, object.metadata?.name, artifact, projection); }
        const binding = bindings.get(container.name);
        return binding ? directRuntime(binding, container, artifact, projection) : undefined;
    });
    if (projected === pod) { return false; }
    cleanupLegacyMount(projected, template, projection.jvmRuntime);
    template.spec = projected;
    if (bindings.size) { removeRuntimeAnnotation(object.metadata); }
    return true;
}

function transform(manifests, artifact, projection) {
    const documents = yaml.loadAll(manifests, { schema: yaml.CORE_SCHEMA }).filter(Boolean);
    const changed = documents.map((object) => { return projectObject(object, artifact, projection); }).some(Boolean);
    return changed ? documents.map((object) => { return `---\n${yaml.dump(object, { noRefs: true, lineWidth: -1 })}`; }).join('') : manifests;
}

/** Configure opt-in, immutable bundle projection for release plans and rendered Kubernetes manifests. */
export default function configuredRuntimeArtifacts({ application, ...options }) {
    const settings = { ...application?.artifacts, ...options };
    const { targets = [], namedJobs = [], document = 'plant/runtime.yaml', tokenKey = 'token', tokenHeader = 'Deploy-Token' } = settings;
    const jvmRuntime = settings.jvmRuntime && { ...(application && jvmDefaults), ...settings.jvmRuntime };
    const rules = commandRules(settings, application);
    function runtimeArtifact(target, env = process.env) {
        const selected = env.SCADA_APP_BUNDLE_TARGET;
        if (!selected) { return null; }
        if (selected !== target || !targets.includes(selected)) { throw new Error('Unexpected SCADA application bundle target'); }
        const { SCADA_CORE_NODE_IMAGE: image, SCADA_CORE_JVM_IMAGE: jvm, SCADA_APP_BUNDLE_URL: url,
            SCADA_APP_BUNDLE_SHA256: sha256, SCADA_APP_BUNDLE_TOKEN_SECRET: name } = env;
        if (!name) { throw new Error('SCADA_APP_BUNDLE_TOKEN_SECRET is required for the private application bundle'); }
        const bundle = applicationBundle({ image, url, sha256, tokenSecret: { name, key: tokenKey, header: tokenHeader } });
        if (jvm) { applicationBundle({ image: jvm, url, sha256 }); }
        return { bundle, jvm, applicationRoot: root };
    }

    function runtimeCommand(kind, name, args = []) {
        return ['scada', 'run', '--dsl', `${root}/${document}`, kind, name, ...(args.length ? ['--', ...args] : [])];
    }

    function jvmCommand() {
        return ['java', '-cp', jvmRuntime.javaClasspath, jvmRuntime.javaMain];
    }

    const projection = { application, rules, jvmRuntime, namedJobs, runtimeCommand, jvmCommand };

    function projectRuntimeManifests(manifests, target, env) {
        const artifact = runtimeArtifact(target, env);
        return artifact ? transform(manifests, artifact, projection) : manifests;
    }

    function withRuntimeArtifacts(plan, target, env) {
        const artifact = runtimeArtifact(target ?? plan.context, env);
        if (!artifact) { return plan; }
        function decorate(stage) {
            if (stage.stages) { return { ...stage, stages: stage.stages.map(decorate) }; }
            return { ...stage, transformManifests(manifests) {
                return transform(stage.transformManifests?.(manifests) ?? manifests, artifact, projection);
            } };
        }
        return decorate(plan);
    }

    function runtimeArtifactJobPrefix(target, original, env) {
        const artifact = runtimeArtifact(target, env);
        if (!artifact) { return original; }
        const revision = createHash('sha256').update(JSON.stringify(artifact.bundle)).digest('hex').slice(0, 12);
        return `${original}-${revision}`;
    }

    return { runtimeArtifact, runtimeCommand, jvmCommand, jvmRuntime, projectRuntimeManifests, withRuntimeArtifacts, runtimeArtifactJobPrefix };
}
