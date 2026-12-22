import { select } from './queries.js';

export function central(input) {
    if (input === undefined) { return null; }
    const { namespace, volumes } = input;
    function valid(name) {
        return typeof name === 'string' && /^[a-z0-9][a-z0-9.-]{0,95}$/u.test(name);
    }
    if (!valid(namespace) || !Array.isArray(volumes) || !volumes.length || volumes.length > 12 ||
        new Set(volumes.map(item => { return item.claim; })).size !== volumes.length) {
        throw new TypeError('Expected a namespace and distinct monitored volumes');
    }
    for (const { claim, warning, critical } of volumes) {
        if (!valid(claim) || !Number.isInteger(warning) || !Number.isInteger(critical) ||
            warning <= 0 || warning >= critical || critical > 100) {
            throw new RangeError('Expected a claim and increasing percentage thresholds');
        }
    }
    return { namespace, volumes };
}

function volume(namespace, claim) {
    const labels = `{namespace="${namespace}",persistentvolumeclaim="${claim}",job="kubernetes-nodes"}`;
    const free = `kubelet_volume_stats_available_bytes${labels}`;
    const size = `kubelet_volume_stats_capacity_bytes${labels}`;
    const used = `max by(namespace,persistentvolumeclaim) (100 * (1 - ${free} / (${size} > 0)))`;
    return { free, used };
}

function space({ namespace, volumes }) {
    return volumes.flatMap(({ claim, warning, critical }) => {
        const { used, free } = volume(namespace, claim);
        return [
            [`${claim} · занято · пороги ${warning} / ${critical}%`, used, 'percent', claim, false, warning, critical],
            [`${claim} · доступно`, `min(${free})`, 'bytes', claim]
        ];
    });
}

export function centralPanels(config) {
    if (!config) { return []; }
    const { namespace, volumes } = config;
    const claims = volumes.map(item => { return item.claim; });
    const free = select('kubelet_volume_stats_available_bytes', 'persistentvolumeclaim', claims)
        .replace('}', `,namespace="${namespace}",job="kubernetes-nodes"}`);
    const scope = `{namespace="${namespace}",job="kubernetes-nodes-cadvisor",container!="",container!="POD"}`;
    const pod = '{{pod}}';
    const claim = '{{persistentvolumeclaim}}';
    return [
        ...space(config),
        ['Central · доступно', free, 'bytes', claim, true],
        ['Central · расход места за час', `-deriv(${free}[1h]) * 3600`, 'bytes', claim, true],
        ['Central · RSS', `sum by(pod) (container_memory_rss${scope})`, 'bytes', pod, true],
        ['Central · CPU, mCPU', `1000 * sum by(pod) (rate(container_cpu_usage_seconds_total${scope}[5m]))`, 'short', pod, true],
        ['Central · готовность контейнеров', `min by(pod) (kube_pod_container_status_ready{namespace="${namespace}"})`, 'short', pod, true],
        ['Central · перезапуски за 15 минут', `sum by(pod) (increase(kube_pod_container_status_restarts_total{namespace="${namespace}"}[15m]))`, 'short', pod, true]
    ];
}

export function volumeChecks(config, notice) {
    if (!config) { return []; }
    return config.volumes.flatMap(({ claim, warning, critical }) => {
        const { used } = volume(config.namespace, claim);
        const missing = notice('CentralVolumeMissing', `absent(${used})`, '2m', `Нет наблюдения тома ${claim}`);
        missing.labels.object = claim;
        return [
            missing,
            notice('CentralVolumeReserveLow', `${used} >= ${warning}`, '1m', `${claim} · проверьте допуск новых источников`),
            notice('CentralVolumeCritical', `${used} >= ${critical}`, '30s', `${claim} · критическое заполнение`, 'critical')
        ];
    });
}

export function volumeIncident({ namespace, volumes }) {
    const expr = volumes.map(({ claim, critical }) => {
        return `(${volume(namespace, claim).used} >= bool ${critical})`;
    }).join(' or ');
    return ['volume', 'Критическое заполнение тома Central', 'persistentvolumeclaim', '30s', '5m', expr,
        'Приостановите подключение новых источников. Проверьте рост данных и резерв тома.'];
}
