import { volumeChecks } from './central.js';
import { stageRules } from './stageRules.js';
import { transport } from './transport.js';
import { missing, signals } from './queries.js';

function notice(alert, expr, wait, summary, severity = 'warning') {
    return { alert, expr, for: wait, labels: { severity }, annotations: { summary } };
}

function equipment(profile, data) {
    return [
        notice('EdgeNodeObservationMissing', missing('node_memory_MemTotal_bytes', 'instance',
            profile.nodes, profile.freshness), '0s', 'Нет наблюдения узла {{ $labels.instance }}'),
        notice('EdgeDiskReserveLow', `${data.free} < 20`, '10m', 'Проверьте запас {{ $labels.instance }} {{ $labels.mountpoint }}'),
        notice('EdgeDiskAtRisk', `(${data.free} < 10) or (${data.remaining} < ${profile.recovery})`,
            '2m', 'Исчерпывается запас {{ $labels.instance }} {{ $labels.mountpoint }}', 'critical'),
        notice('EdgeMemoryPressure', `(${data.memory} < 15) and (${data.pressure} > 0.01)`,
            '5m', 'Давление памяти на {{ $labels.instance }}')
    ];
}

function control(profile, data) {
    if (!profile.voters.length) { return []; }
    const quorum = Math.floor(profile.voters.length / 2) + 1;
    return [
        notice('EdgeControlObservationMissing', missing('scada_etcd_sample_timestamp_seconds', 'member',
            profile.voters, profile.freshness), '0s', 'Нет отчёта Control {{ $labels.member }}'),
        notice('EdgeControlReserveLost', `${data.votes} < ${profile.voters.length}`, '90s', 'Снижен подтверждённый резерв Control'),
        notice('EdgeControlMajorityUnverified', `${data.votes} < ${quorum}`, '30s',
            'Не подтверждено большинство Control. Проверьте наблюдатель и запись', 'critical'),
        notice('EdgeControlLag', `${data.vote('scada_etcd_raft_lag')} > ${profile.lag} or ${data.vote('scada_etcd_proposal_lag')} > ${profile.lag}`,
            '90s', 'Отстаёт Control {{ $labels.member }}')
    ];
}

function terminals(profile, data) {
    if (!profile.devices.length) { return []; }
    const charge = data.tablet('tablet_battery_percent');
    const power = data.tablet('tablet_power_connected');
    return [
        notice('EdgeTerminalUnobserved', data.offline, '0s', 'Нет свежего отчёта {{ $labels.device }}'),
        notice('EdgeTerminalPower', `(${charge} < 20) and (${power} == 0) and on(device) (time() - max by(device) (${data.tablet('tablet_mdm_last_seen_seconds')}) < ${profile.freshness})`,
            '1m', 'Проверьте питание {{ $labels.device }}'),
        notice('EdgeTerminalFrozen', `(${data.tablet('tablet_ui_responsive')} == 0) and on(device) (${data.age} <= ${profile.freshness})`,
            '1m', 'Интерфейс {{ $labels.device }} не отвечает')
    ];
}

function routes(profile) {
    if (!profile.routes.length) { return []; }
    const { active, observed, age, replication } = transport(profile);
    return [
        notice('EdgeExportObservationMissing', `${active} unless ${observed}`, '30s', 'Нет наблюдения {{ $labels.route }}'),
        notice('EdgeExportPending', `${age} > ${profile.freshness}`, '1m', 'Проверьте квитанцию {{ $labels.route }}'),
        notice('EdgeExportBufferExhausted', `(${replication('buffer_available_bytes')} <= 0) and ${active} and ${observed}`,
            '0s', 'Исчерпан резерв {{ $labels.route }}', 'critical')
    ];
}

function journalChecks(profile) {
    return profile.journalInstances.flatMap(instance => {
        return profile.domains.map(domain => {
            const selector = `{domain="${domain}",instance="${instance}"}`;
            const ready = `scada_edge_journal_ready${selector}`;
            const age = `time() - scada_edge_journal_observation_timestamp_seconds${selector}`;
            const fresh = `(${ready} == 1) and (${age} >= 0) and (${age} <= ${profile.freshness})`;
            const check = notice('EdgeJournalObservationMissing', `absent(${fresh})`, '30s',
                `${instance} · ${domain} · Нет свежего снимка журнала. Проверьте доступ и контрольную точку.`);
            check.labels.object = `${instance}/${domain}`;
            return check;
        });
    });
}

export function rules(profile) {
    const data = signals(profile);
    const checks = [...equipment(profile, data), ...control(profile, data), ...terminals(profile, data), ...routes(profile), ...stageRules(profile), ...journalChecks(profile), ...volumeChecks(profile.central, notice)];
    return { groups: [{ name: `edge-${profile.id}`, interval: '15s', rules: checks.map(check => {
        return { ...check, labels: { ...check.labels, installation: profile.id, delivery: 'shadow' } };
    }) }] };
}
