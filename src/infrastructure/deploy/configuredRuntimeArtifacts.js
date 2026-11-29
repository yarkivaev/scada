import { createHash } from 'node:crypto';
import yaml from 'js-yaml';
import { applicationBundle, projectApplicationBundle } from './applicationBundle.js';

const root = '/opt/scada/app';

function commandRules(services, jobs) {
    return [['--service', services], ['--job', jobs]].flatMap(([kind, entries]) => {
        return Object.entries(entries ?? {}).map(([prefix, name]) => { return { kind, name, match: ['node', ...prefix.split(' ')] }; });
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

function select(container, workload, { bundle, jvm }, { rules, jvmRuntime, namedJobs, runtimeCommand, jvmCommand }) {
    const args = [...(container.command ?? []), ...(container.args ?? [])];
    const rule = rules.find(({ match }) => { return matches(args, match); });
    if (rule) { return replaceNode(container, bundle.image, runtimeCommand(rule.kind, rule.name, args.slice(rule.match.length))); }
    if (jvmRuntime && jvmRuntime.container === container.name && matches(container.args ?? [], jvmRuntime.argsPrefix)) {
        if (!jvm) { throw new Error('SCADA_CORE_JVM_IMAGE is required for the selected JVM runtime'); }
        const mounts = container.volumeMounts?.filter(({ name }) => { return name !== jvmRuntime.legacyMount; });
        return { image: jvm, command: jvmCommand(), volumeMounts: mounts ?? [],
            mountPath: jvmRuntime.mountPath, subPath: jvmRuntime.subPath,
            env: [{ name: 'SCADA_RUNTIME_PROFILE', value: jvmRuntime.profile }] };
    }
    const job = namedJobs.find(({ workloads, container: name }) => { return workloads.includes(workload) && name === container.name; });
    if (job) { return replaceNode(container, bundle.image, runtimeCommand('--job', job.name)); }
    return undefined;
}

function projectObject(object, artifact, projection) {
    const template = object?.kind === 'CronJob' ? object.spec?.jobTemplate?.spec?.template : object?.spec?.template;
    const pod = template?.spec;
    if (!pod?.containers) { return false; }
    const projected = projectApplicationBundle(pod, artifact.bundle, (container) => {
        return select(container, object.metadata?.name, artifact, projection);
    });
    if (projected === pod) { return false; }
    const { legacyMount, legacyAnnotation } = projection.jvmRuntime ?? {};
    const legacyUsed = [...projected.containers, ...projected.initContainers].some((container) => {
        return container.volumeMounts?.some(({ name }) => { return name === legacyMount; });
    });
    if (legacyMount && !legacyUsed) {
        projected.volumes = projected.volumes.filter(({ name }) => { return name !== legacyMount; });
        if (legacyAnnotation && template.metadata?.annotations) { delete template.metadata.annotations[legacyAnnotation]; }
    }
    template.spec = projected;
    return true;
}

function transform(manifests, artifact, projection) {
    const documents = yaml.loadAll(manifests, { schema: yaml.CORE_SCHEMA }).filter(Boolean);
    const changed = documents.map((object) => { return projectObject(object, artifact, projection); }).some(Boolean);
    return changed ? documents.map((object) => { return `---\n${yaml.dump(object, { noRefs: true, lineWidth: -1 })}`; }).join('') : manifests;
}

/** Configure opt-in, immutable bundle projection for release plans and rendered Kubernetes manifests. */
export default function configuredRuntimeArtifacts({ targets, services, jobs, namedJobs = [], jvmRuntime,
    document = 'plant/runtime.yaml', tokenKey = 'token', tokenHeader = 'Deploy-Token' }) {
    const rules = commandRules(services, jobs);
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

    const projection = { rules, jvmRuntime, namedJobs, runtimeCommand, jvmCommand };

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
