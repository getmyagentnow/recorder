import type { NormalizationReport } from "../schema/activity";

export function emptyReport(): NormalizationReport {
  return {
    records_in: { otel_logs: 0, otel_spans: 0, hooks: 0 },
    activities_out: 0,
    joined_tool_calls: 0,
    orphans: {},
    duplicates_collapsed: 0,
    quarantined_parse_errors: 0,
    unsupported_events: 0,
    dropped_meta: 0,
    foreign_session_records: 0,
    stripped_field_total: 0,
    redacted_values: 0,
    conflicts: 0,
    unknown_fields_recorded: 0,
    dispositions: { mapped: 0, auxiliary_joined: 0, operational: 0, meta_ignored: 0, unsupported: 0, malformed: 0 },
    records_received: 0,
    folded_source_duplicates: 0,
    correlation_quality: { incomplete: 0, ambiguous: 0, uncheckable: 0 },
  };
}
