import appReleases from '../../application/deploy/appReleases.js';
import { liveChartApps, liveChartValues } from '../../application/deploy/liveReleaseOverlay.js';
import readDeploymentDocument from '../../application/deploy/readDeploymentDocument.js';
import releases from '../../application/deploy/releases.js';
import { centralTelemetryChartEnv } from './centralTelemetry.js';

/** Render a declared archive contour with its immutable live chart overlays. */
export default function configuredArchivePlan(file, policy) {
    const declarations = readDeploymentDocument(file).liveReleases;
    function withLive(values, target) {
        return Object.hasOwn(declarations, target) ? liveChartValues(values, declarations[target].chart) : values;
    }
    function withLiveApps(apps, target) {
        return Object.hasOwn(declarations, target) ? liveChartApps(apps, declarations[target].apps) : apps;
    }
    return { withLive, withLiveApps,
        plan(target = policy.target) {
            if (target !== policy.target) { throw new Error(policy.targetError); }
            const document = readDeploymentDocument(file);
            const projected = releases(document, target);
            return { context: policy.context, namespace: policy.namespace, release: target,
                scada: withLive({ ...projected.scada, env: centralTelemetryChartEnv(document, policy.file, projected.scada.env) }, target),
                apps: withLiveApps(appReleases(projected.apps, target), target) };
        } };
}
