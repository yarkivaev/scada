import { centralPanels } from './central.js';
import { matrix } from './matrix.js';
import { transportPanels } from './transport.js';
import { select, signals } from './queries.js';

function panel(source, spec, index, width, top) {
    const [title, expr, unit, legendFormat, trend = false] = spec;
    const datasource = { type: 'prometheus', uid: source };
    const defaults = { unit, noValue: 'Нет данных', decimals: unit === 'percent' ? 1 : 0 };
    if (spec[5]) {
        defaults.thresholds = { mode: 'absolute', steps: [
            { color: 'green', value: null }, { color: 'orange', value: spec[5] }, { color: 'red', value: spec[6] }
        ] };
    }
    return {
        id: index + 1, title, datasource, type: trend ? 'timeseries' : 'stat',
        gridPos: { x: index * width % 24, y: top, w: width, 'h': trend ? 8 : 5 },
        targets: [{ refId: 'A', expr, datasource, legendFormat, instant: !trend, range: trend }],
        fieldConfig: { defaults, overrides: [] },
        options: trend ? { tooltip: { mode: 'multi' } } : {
            colorMode: spec[5] ? 'value' : 'none', graphMode: 'none', textMode: 'auto',
            reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }
        }
    };
}

function dashboard(profile, names, name, specs) {
    let top = 0;
    const links = Object.entries(names).filter(([key]) => { return key !== name; }).map(([key, title]) => {
        return { type: 'link', title, url: `${profile.basePath}/d/${profile.id}-${key}`, keepTime: true };
    });
    return {
        title: `Edge · ${names[name]} · ${profile.id}`, uid: `${profile.id}-${name}`,
        schemaVersion: 39, tags: ['scada', profile.id], timezone: 'browser', refresh: '30s',
        time: { from: 'now-6h', to: 'now' }, links,
        panels: specs.map((spec, index) => {
            const result = panel(profile.datasource, spec, index, 12, top);
            if (index % 2 === 1) { top += result.gridPos.h; }
            return result;
        })
    };
}

function overview(profile, data) {
    return [
        ['Нет наблюдения узла · 1 = проверить', data.missingNodes, 'short', '{{instance}}', false, 1, 2],
        ['Нет свежего отчёта терминала · 1 = проверить', `clamp_max(${data.offline}, 1)`, 'short', '{{device}}', false, 1, 2],
        [`Узлы со свежим отчётом из ${profile.nodes.length}`, data.nodes, 'short', 'Узлы'],
        [`Подтверждены участники Control из ${profile.voters.length}`, data.votes, 'short', 'Control'],
        ['Терминалы без отчёта · количество', `count(${data.offline}) or vector(0)`, 'short', 'Нет связи'],
        ['До резерва диска при текущем росте', `min by(instance) (${data.remaining})`, 's', '{{instance}}'],
        ['Доступно памяти', data.memory, 'percent', '{{instance}}', true],
        ['Свободно на диске', data.free, 'percent', '{{instance}} {{mountpoint}}', true],
        ['Возраст отчёта терминала', data.age, 's', '{{device}}', true],
        ['Давление ввода-вывода', `100 * rate(${data.node('node_pressure_io_waiting_seconds_total')}[5m])`, 'percent', '{{instance}}', true]
    ];
}

function paths(profile, data) {
    function stage(metric) { return select(metric, 'machine', profile.machines); }
    return [
        ['Возраст отчёта терминала', data.age, 's', '{{device}}', false, profile.freshness * 2 / 3, profile.freshness],
        ['Отклик экрана · 1 = отвечает', `${data.tablet('tablet_ui_responsive')} and on(device) (${data.age} <= ${profile.freshness})`, 'short', '{{device}}'],
        ['Последнее наблюдение этапа', `time() - ${stage('scada_last_observation_timestamp_seconds')}`, 's', '{{machine}} {{stage}}'],
        ['Возраст последнего успеха', `time() - ${stage('scada_stage_last_success_timestamp_seconds')}`, 's', '{{machine}} {{stage}}'],
        ['Ожидает обработки', stage('scada_pending_items'), 'short', '{{machine}} {{stage}}', true],
        ['Самая старая операция', stage('scada_oldest_pending_age_seconds'), 's', '{{machine}} {{stage}}', true],
        ['Отклик интерфейса · последний отчёт', data.tablet('tablet_ui_responsive'), 'short', '{{device}}', true],
        ['Заряд · последний отчёт', data.tablet('tablet_battery_percent'), 'percent', '{{device}}', true],
        ['Возраст отчёта MDM', `time() - ${data.tablet('tablet_mdm_last_seen_seconds')}`, 's', '{{device}}', true],
        ['Потери пакетов', `100 * ${data.tablet('tablet_ping_loss_ratio')}`, 'percent', '{{device}} {{source}}', true]
    ];
}

function resources(profile, data) {
    function queue(metric) { return select(metric, 'edge_id', profile.edgeIds); }
    return [
        ['Доступно на диске', data.fs, 'bytes', '{{instance}} {{mountpoint}}'],
        ['Возраст отчёта Control', `time() - ${data.vote('scada_etcd_sample_timestamp_seconds')}`, 's', '{{member}}'],
        ['Отставание Raft', data.vote('scada_etcd_raft_lag'), 'short', '{{member}}', true],
        ['Использование квоты Control', data.vote('scada_etcd_quota_percent'), 'percent', '{{member}}', true],
        ['Давление памяти', `100 * ${data.pressure}`, 'percent', '{{instance}}', true],
        ['Доступная память', data.node('node_memory_MemAvailable_bytes'), 'bytes', '{{instance}}', true],
        ['RabbitMQ · ready, включая удерживаемую историю', `topk(10, ${queue('rabbitmq_detailed_queue_messages_ready')})`, 'short', '{{edge_id}} · {{queue}}', true],
        ['RabbitMQ · без подтверждения потребителя', `topk(10, ${queue('rabbitmq_detailed_queue_messages_unacked')})`, 'short', '{{edge_id}} · {{queue}}', true],
        ['Чтение с диска', `rate(${data.node('node_disk_read_bytes_total')}[5m])`, 'Bps', '{{instance}} {{device}}', true],
        ['Запись на диск', `rate(${data.node('node_disk_written_bytes_total')}[5m])`, 'Bps', '{{instance}} {{device}}', true],
        ...centralPanels(profile.central),
        ...transportPanels(profile)
    ];
}

export function dashboards(profile) {
    const data = signals(profile);
    const names = { overview: 'Обзор', paths: 'Машины и терминалы', resources: 'Ресурсы и резерв' };
    const home = dashboard(profile, names, 'overview', overview(profile, data));
    if (profile.stages.length) {
        for (const item of home.panels.slice(4)) { item.gridPos.y += 9; }
        home.panels.splice(4, 0, matrix(profile, 10));
    }
    return [
        home,
        dashboard(profile, names, 'paths', paths(profile, data)),
        dashboard(profile, names, 'resources', resources(profile, data))
    ];
}
