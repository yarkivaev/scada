export function expression(entry, freshness) {
    const { machine, stage, mode, budgetSeconds } = entry;
    const labels = `{machine="${machine}",stage="${stage}"}`;
    const sample = `scada_last_observation_timestamp_seconds${labels}`;
    const age = `(time() - ${sample})`;
    const fresh = `(${age} >= 0 and ${age} <= ${freshness})`;
    const periodic = mode === 'periodic';
    const evidence = periodic ? `scada_stage_last_success_timestamp_seconds${labels}` : `scada_oldest_pending_age_seconds${labels}`;
    const delay = periodic ? `(time() - ${evidence})` : evidence;
    const missing = `absent(${sample}) or (${age} > ${freshness}) or (${age} < 0) or (${fresh} unless (${delay} >= 0))`;
    return { missing, breach: `(${delay} > ${budgetSeconds}) and ${fresh}`,
        early: `(${delay} > ${budgetSeconds * 0.7}) and (${delay} <= ${budgetSeconds}) and ${fresh}`,
        integrity: `scada_stage_integrity_fault${labels} == 1` };
}

export function stageRules(profile) {
    return profile.stages.flatMap(entry => {
        const expr = expression(entry, profile.freshness);
        const object = `${entry.machine}/${entry.stage}`;
        function rule(alert, condition, severity, summary, wait = '0s') {
            return {
                alert, expr: condition, for: wait,
                labels: { severity, object, scope: 'edge', incident: alert },
                annotations: { summary: `${object} · ${summary}` }
            };
        }
        return [
            rule('EdgeStageUnknown', expr.missing, 'warning', 'Нет актуального наблюдения', '30s'),
            rule('EdgeStageDelayed', expr.early, 'warning', 'Растёт возраст данных', '30s'),
            rule('EdgeStageOverdue', expr.breach, 'critical', `Превышен допуск ${entry.budgetSeconds} с`),
            rule('EdgeStageInconsistent', expr.integrity, 'critical', 'Нарушена целостность результата')
        ];
    });
}
