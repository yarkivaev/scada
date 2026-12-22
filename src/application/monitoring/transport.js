import { select } from './queries.js';

export function transport(profile) {
    function replication(metric) {
        return select(`scada_replication_${metric}`, 'route', profile.routes)
            .replace('}', `,site="${profile.site}"}`);
    }
    function journal(metric) {
        return select(`scada_edge_journal_${metric}`, 'domain', profile.domains)
            .replace('}', `,instance=~"${profile.nodes.map(name => { return name.replaceAll('.', '[.]'); }).join('|')}"}`);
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
        panels.push(['Журнал · ожидает выгрузки', journal('pending'), 'short', copy, true],
            ['Позиция потока · по репликам', journal('stream_offset'), 'short', copy, true]);
    }
    return panels;
}
