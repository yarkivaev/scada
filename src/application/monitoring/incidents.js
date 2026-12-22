import { volumeIncident } from './central.js';
import { monitoring } from './profile.js';
import { select } from './queries.js';

function control(voters, freshness) {
    function metric(name) {
        return select(`scada_etcd_${name}`, 'member', voters).replace('{', '{cluster_role="control",');
    }
    const age = `time() - ${metric('sample_timestamp_seconds')}`;
    const healthy = `(${metric('healthy')} == 1) and (${age} >= 0) and (${age} <= ${freshness})`;
    const quorum = Math.floor(voters.length / 2) + 1;
    return ['control', 'Control без подтверждённого большинства', 'control', '60s', '2m',
        `(count(count by(member) (${healthy})) or vector(0)) < bool ${quorum}`,
        `Свежих подтверждений меньше ${quorum}. Проверьте наблюдатель и возможность записи.`];
}

function criteria(profile, observers) {
    const { voters = [], nodes, devices = [], freshness = 90 } = profile;
    const checks = [];
    if (voters.length) {
        checks.push(control(voters, freshness));
    }
    function disk(name) {
        return select(`node_filesystem_${name}_bytes`, 'instance', nodes)
            .replace('}', ',mountpoint="/",fstype=~"ext4|xfs|btrfs|zfs"}');
    }
    checks.push(['disk', 'Критический остаток на диске', 'instance', '2m', '5m',
        `min by(instance) (${disk('avail')} / ${disk('size')}) < bool 0.05`,
        'На корневом томе осталось меньше 5%. Проверьте рост журналов и свободное место.']);
    if (profile.central) { checks.push(volumeIncident(profile.central)); }
    if (devices.length) {
        if (!Array.isArray(observers) || new Set(observers).size !== 2 || observers.length !== 2 ||
            observers.some(id => { return typeof id !== 'string' || !/^[a-zA-Z0-9_.-]{1,96}$/u.test(id); })) {
            throw new TypeError('Two distinct terminal observers required');
        }
        const seen = select('tablet_last_seen_seconds', 'device', devices);
        const loss = observers.map(id => {
            const ping = select('tablet_ping_loss_ratio', 'device', devices).replace('}', `,source="${id}"}`);
            return `(min by(device) (${ping} and (time() - timestamp(${ping}) < ${freshness})) == bool 1)`;
        });
        checks.push(['terminal', 'Терминал недоступен', 'device', '1m', '10m',
            [`(time() - max by(device) (${seen}) > bool 180)`, ...loss].join(' * on(device) '),
            'Нет отчёта приложения и связи из двух точек. Проверьте питание и сеть на месте.']);
    }
    return checks;
}

function queries(datasourceUid, expr) {
    return [
        { refId: 'A', datasourceUid, relativeTimeRange: { from: 300, to: 0 }, model: { instant: true, range: false, expr } },
        { refId: 'C', datasourceUid: '__expr__', model: { type: 'threshold', expression: 'A',
            conditions: [{ evaluator: { type: 'gt', params: [0] } }] } }
    ];
}

/** Grafana file provisioning. An explicit live opt-in is required even for P1. */
export function grafanaIncidents(profile, { observers, live = false, origin = '' } = {}) {
    monitoring(profile);
    if (origin && (typeof origin !== 'string' || !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?$/u.test(origin))) {
        throw new TypeError('Expected HTTPS origin');
    }
    const { id, datasource, basePath = '' } = profile;
    const url = `${origin}${basePath}/d/${id}-overview`;
    const rules = criteria(profile, observers).map(([incident, title, key, wait, keepFiringFor, expr, text]) => {
        const object = key === 'control' ? 'control' : `{{ .Labels.${key} }}`;
        return {
            uid: `${id}-p1-${incident}`, title, condition: 'C', noDataState: 'KeepLast', execErrState: 'KeepLast',
            for: wait, keepFiringFor, isPaused: live !== true, data: queries(datasource, expr),
            labels: { severity: 'critical', priority: 'P1', scope: 'edge', installation: id,
                incident, object, delivery: live === true ? 'live' : 'shadow' },
            annotations: { summary: `${object} · ${text} ${url}` }
        };
    });
    return { orgId: 1, name: `${id} P1`, folder: id, interval: '30s', rules };
}
