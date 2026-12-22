function validateSettings(settings, policy) {
    const { rawBackend, stateBackend, errors } = policy;
    if (settings.rawBackend !== rawBackend || settings.stateBackend !== stateBackend) { throw new Error(errors.backends); }
    if (!Number.isSafeInteger(settings.retentionDays) || settings.retentionDays < 1 || settings.retentionDays > 365) {
        throw new Error(errors.retention);
    }
    if (!/^[a-z0-9][a-z0-9.-]*$/u.test(settings.tokenSecret ?? '') || !/^[A-Za-z0-9._-]+$/u.test(settings.tokenKey ?? '')) {
        throw new Error(errors.secret);
    }
    if (!/^(?:\*|\d+(?:[-/,]\d+)*)(?:\s+(?:\*|\d+(?:[-/,]\d+)*)){4}$/u.test(settings.purgeSchedule ?? '')) {
        throw new Error(errors.schedule);
    }
    const missing = policy.roles.find((role) => { return !/^\S+@sha256:[a-f0-9]{64}$/u.test(settings.images?.[role] ?? ''); });
    if (missing) { throw new Error(errors.image.replace('{role}', missing)); }
}

/** Verify the declared immutable candidates and retention policy for an optional mixed-store history. */
export default function mixedStoreHistory(policy) {
    return function normalize(settings = { enabled: false }) {
        if (typeof settings.enabled !== 'boolean') { throw new Error(policy.errors.enabled); }
        if (!settings.enabled) { return { ...settings, enabled: false }; }
        validateSettings(settings, policy);
        const writerEpoch = settings.writerEpoch ?? 1;
        if (!Number.isSafeInteger(writerEpoch) || writerEpoch < 1) { throw new Error(policy.errors.epoch); }
        return { ...settings, protocol: policy.protocol, writerEpoch };
    };
}
