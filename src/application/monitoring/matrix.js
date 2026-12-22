import { expression } from './stageRules.js';

function status(entry, freshness) {
    const { missing, breach, early, integrity } = expression(entry, freshness);
    const outcome = `(${integrity}) * 0 + 3 or (${breach}) * 0 + 3 or (${missing}) * 0 + 2 or (${early}) * 0 + 1`;
    return `max by(machine,stage) (${outcome}) or label_replace(label_replace(vector(0), "machine", "${entry.machine}", "", ""), "stage", "${entry.stage}", "", "")`;
}

export function matrix(profile, top) {
    const datasource = { type: 'prometheus', uid: profile.datasource };
    const expr = profile.stages.map(entry => { return `(${status(entry, profile.freshness)})`; }).join(' or ');
    const mappings = [{ type: 'value', options: {
        0: { text: 'В норме', color: 'green' }, 1: { text: 'Задержка', color: 'orange' },
        2: { text: 'Нет наблюдения', color: 'gray' }, 3: { text: 'Нарушение', color: 'red' }
    } }];
    return {
        id: 100, title: 'Работа функций · по машинам', type: 'table', datasource,
        description: 'Серый статус требует проверки источника наблюдений. Пустая ячейка не входит в профиль.',
        gridPos: { x: 0, y: top, w: 24, 'h': 9 },
        targets: [{ refId: 'A', expr, datasource, instant: true, range: false, format: 'table' }],
        transformations: [{ id: 'groupingToMatrix', options: { rowField: 'machine', columnField: 'stage', valueField: 'Value' } }],
        fieldConfig: { defaults: { mappings, noValue: '—', custom: { cellOptions: { type: 'color-text' } } }, overrides: [] },
        options: { showHeader: true }
    };
}
