import { select } from './queries.js';

export function transport(profile) {
    function replication(metric) {
        return select(`scada_replication_${metric}`, 'route', profile.routes)
            .replace('}', `,site="${profile.site}"}`);
    }
    const instances = profile.journalInstances.length ? profile.journalInstances : profile.nodes;
    function journal(metric) {
        return select(`scada_edge_journal_${metric}`, 'domain', profile.domains)
            .replace('}', `,instance=~"${instances.map(name => { return name.replaceAll('.', '[.]'); }).join('|')}"}`);
    }
    const active = `(${replication('assigned')} == 1)`;
    const observed = `(time() - ${replication('observed_timestamp_seconds')} <= ${profile.freshness})`;
    const age = `${replication('oldest_pending_seconds')} and ${active} and ${observed}`;
    return { replication, journal, age, active, observed };
}

export function transportPanels(profile) {
    const { replication, journal, age } = transport(profile);
    const label = '{{site}} · {{route}} · {{source}}';
    const copy = '{{instance}} · {{domain}}';
    const panels = [];
    if (profile.routes.length) {
        panels.push(['Ожидание квитанции · только назначенные', age, 's', label, true],
            ['Возраст наблюдения транспорта', `time() - ${replication('observed_timestamp_seconds')}`, 's', label, true],
            ['Пакет до квитанции · размер JSON', replication('pending_bytes'), 'bytes', label, true],
            ['Доступно сверх резерва', replication('buffer_available_bytes'), 'bytes', label, true]);
    }
    if (profile.domains.length) {
        panels.push(['Журнал · доступность снимка', journal('ready'), 'short', copy, true],
            ['Возраст последнего успешного снимка', `time() - ${journal('observation_timestamp_seconds')}`, 's', copy, true],
            ['Ошибки чтения контрольной точки за 5 минут', `increase(${journal('errors_total')}[5m])`, 'short', copy, true],
            ['Номер локальной выгрузки', journal('revision'), 'short', copy, true],
            ['Подтверждённая выгрузка', journal('confirmed_revision'), 'short', copy, true],
            ['Журнал · ожидает выгрузки', journal('pending'), 'short', copy, true],
            ['Позиция потока · по репликам', journal('stream_offset'), 'short', copy, true]);
    }
    return panels;
}
