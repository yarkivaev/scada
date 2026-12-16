/**
 * Returns whether a migration file applies to the given database profile.
 *
 * @param {string} fileName - migration file name
 * @param {string} profile - sink database profile: central or edge
 * @returns {boolean}
 */
export function migrationApplies(fileName, profile) {
    if (fileName.startsWith('E')) {
        return profile === 'edge';
    }
    if (fileName.startsWith('C')) {
        return profile === 'central';
    }
    return true;
}

const privilegedOnly = new Set([
    'C0002__central_revoke_delete.sql',
    'C0004__central_operations_grants.sql',
    'C0005__central_operators_grants.sql',
    'C0006__central_operators_registration.sql',
    'C0007__central_segment_replace_delete.sql',
    'C0008__segment_write_receipts_grants.sql',
    'E0002__edge_retention_delete.sql',
    'E0003__edge_operations_grants.sql',
    'E0004__edge_operations_delete.sql',
    'E0005__historical_telemetry_grants.sql',
    'E0008__metric_receipts_grants.sql',
    'E0012__external_history_grants.sql',
    'E0014__history_correction_grants.sql',
    'E0016__history_retention_grants.sql',
    'E0019__segment_write_fence.sql',
    'E0020__segment_write_fence_grants.sql',
    'E0022__history_replica_outbox_grants.sql',
    'E0024__timeline_replica_origin_grants.sql',
    'E0026__history_processor_properties_grants.sql',
    'E0028__processor_output_generation.sql',
    'E0030__classifier_late_input_grants.sql',
    'E0032__classifier_observation_journal_grants.sql',
    'E0033__canonical_late_observation_dispatch.sql',
    'E0033__history_classifier_transition.sql',
    'E0034__history_classifier_resume_boundary.sql'
]);

/**
 * Privilege migrations run as scada only, not supervisor_sink.
 *
 * @param {string} fileName - migration file name
 * @returns {boolean}
 */
export function migrationSinkRunnable(fileName) {
    return !privilegedOnly.has(fileName);
}
