function caption(value) {
    if (typeof value !== 'string' || !/^[\p{L}\d][\p{L}\d ._·/-]{0,90}$/u.test(value)) {
        throw new TypeError('Invalid coverage caption');
    }
    return value;
}

function matcher([key, value]) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/u.test(key) ||
        typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/u.test(value)) {
        throw new TypeError('Invalid coverage selector');
    }
    return `${key}="${value}"`;
}

function observation({ metric = 'up', labels, planned = false }, freshness) {
    if (typeof metric !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]*$/u.test(metric) ||
        typeof planned !== 'boolean' || !labels || !Object.keys(labels).length) {
        throw new TypeError('Invalid binary observation');
    }
    const sample = `${metric}{${Object.entries(labels).map(matcher).join(',')}}`;
    const age = `(time() - timestamp(${sample}))`;
    if (planned) { return `count(${sample}) * 0 + 4 or vector(3)`; }
    const fresh = `(min(${age}) >= 0 and max(${age}) <= ${freshness})`;
    const result = `(min(${sample}) == 1 and max(${sample}) == 1) or count(${sample}) * 0 + 2`;
    return `((${result}) and ${fresh}) or vector(0)`;
}

function targets(items, profile, datasource) {
    if (!Array.isArray(items) || !items.length || items.length > 12 ||
        new Set(items.map(item => { return item.name; })).size !== items.length) {
        throw new TypeError('Invalid coverage inventory');
    }
    return items.map((item, index) => {
        return { datasource, instant: true, range: false, refId: String.fromCharCode(65 + index),
            legendFormat: caption(item.name), expr: observation(item, profile.freshness) };
    });
}

function group(entry, profile, index) {
    const datasource = { type: 'prometheus', uid: profile.datasource };
    const mappings = [{ type: 'value', options: {
        0: { text: 'Нет наблюдения', color: 'orange' }, 1: { text: 'Есть сигнал', color: 'green' },
        2: { text: 'Сбой', color: 'red' }, 3: { text: 'Не подключён', color: 'gray' },
        4: { text: 'Вне допуска', color: 'orange' }
    } }];
    return {
        id: 201 + index, type: 'stat', title: caption(entry.title), datasource,
        description: 'Проверяется только указанный сигнал. Доступность метрик не гарантирует работу всей функции.',
        gridPos: { x: 0, y: 0, w: 24, 'h': entry.items.length > 6 ? 7 : 5 },
        targets: targets(entry.items, profile, datasource),
        fieldConfig: { defaults: { mappings, noValue: 'Нет данных' }, overrides: [] },
        options: { colorMode: 'value', graphMode: 'none', textMode: 'value_and_name',
            reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false } }
    };
}

function incidents(id) {
    return {
        id: 200, title: 'P1 · инциденты и ожидание подтверждения', type: 'alertlist', targets: [],
        gridPos: { x: 0, y: 0, w: 24, 'h': 6 },
        options: { maxItems: 10, sortOrder: 3, dashboardAlerts: false, groupMode: 'default', groupBy: [],
            alertName: '', showInstances: true, viewMode: 'list', showInactiveAlerts: false,
            alertInstanceLabelFilter: `{installation="${id}",scope="edge",priority="P1",delivery="live"}`,
            stateFilter: { firing: true, pending: true, recovering: true, noData: true, normal: false, error: true } }
    };
}

function prepend(views, extra, profile) {
    for (const view of views) {
        const panels = extra[view.uid.slice(profile.id.length + 1)];
        let top = 0;
        for (const item of panels) {
            item.gridPos.y = top;
            top += item.gridPos.h;
        }
        for (const item of view.panels) { item.gridPos.y += top; }
        view.panels.unshift(...panels);
    }
    return views;
}

export function coverage(views, profile) {
    if (!Array.isArray(profile.coverage) || profile.coverage.length > 12) {
        throw new TypeError('Invalid coverage groups');
    }
    if (!profile.coverage.length) { return views; }
    const extra = { overview: [incidents(profile.id)], paths: [], resources: [] };
    profile.coverage.forEach((entry, index) => {
        if (!Object.hasOwn(extra, entry.view)) { throw new TypeError('Invalid coverage view'); }
        extra[entry.view].push(group(entry, profile, index));
    });
    return prepend(views, extra, profile);
}
