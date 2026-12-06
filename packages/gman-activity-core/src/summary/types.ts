// gman.summary.v1 — canonical session-summary contract.
//
// By design, task completion, impact/consequence, and
// intent are unrepresentable — the fields exist only as the constants
// "not_derivable" / {source:"none"}. Every projection-derived claim lives
// under one degradable member (`derived`) so the capped state is structurally
// encodable. Counts are exact over the validated, contract-matching
// population; evidence links are bounded exemplars with completeness
// metadata. The canonical object is clock-free: no computed_at, no recency —
// time-relative presentation lives in a non-persisted wrapper outside this
// package.
import { z } from "zod";
import { containsSecret } from "../normalize/privacy";

export const SUMMARY_SCHEMA_VERSION = "gman.summary.v1" as const;
export const SUMMARY_INPUT_CONTRACT = "gman.activity.v1" as const;
export const DERIVATION_VERSION = "1.0.0" as const;

/** Closed v1 Write-family (changing it requires a derivation_version bump). */
export const WRITE_FAMILY = ["Write", "Edit", "MultiEdit", "NotebookEdit"] as const;

/** Closed conflict-field allowlist — exactly the names activity-core emits (join.ts). */
export const CONFLICT_FIELD_ALLOWLIST = [
  "tool_input",
  "hook_duration_ms",
  "is_interrupt",
  "decision",
  "tool_result",
  "duration_ms",
  "execution_status",
] as const;

export const EXEMPLAR_CAP = 8;
export const PROJECTION_CAP = 2_000; // benchmark-gated: worst-valid candidate ~2 KB/row ⇒ ~4 MB envelope budget (measured)
export const FAMILY_CAP = 16;
export const PHASE_CAP = 8;
export const SUBAGENT_CAP = 16;
export const MOMENT_CAP = 32;
export const TARGET_SAMPLE_CAP = 8;

export const CRITICAL_KINDS = [
  "failure",
  "denial",
  "timeout",
  "capture_coverage_record",
  "write_success_status",
  "subagent_start",
  "subagent_stop",
] as const;
export type CriticalKind = (typeof CRITICAL_KINDS)[number];

export const UNAVAILABLE_REASONS = [
  "no_supporting_evidence",
  "not_assessable_from_cloud_evidence",
  "extraction_incomplete",
  "input_contract_mismatch",
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];
export interface Unavailable {
  available: false;
  reason: UnavailableReason;
}
export const unavailable = (reason: UnavailableReason): Unavailable => ({ available: false, reason });
export const isUnavailable = (v: unknown): v is Unavailable =>
  typeof v === "object" && v !== null && (v as Unavailable).available === false;

export interface EvidenceRef {
  exemplar_event_ids: string[]; // ≤8, presentation-ordered, validated 32-hex
  count: number; // exact over the validated matching population
  links_complete: boolean; // count === exemplar_event_ids.length
}
/** Invalid rows cannot be referenced by (unvalidated) event ids — server-authored arrival ids only. */
export interface InvalidRowEvidenceRef {
  exemplar_arrival_ids: string[]; // ≤8, validated bigint text, presentation-ordered
  count: number;
  links_complete: boolean;
}

export const EXECUTION_STATUSES = ["success", "failure", "denied", "timeout", "cancelled", "unknown", "not_applicable"] as const;
export type ExecutionStatusV1 = (typeof EXECUTION_STATUSES)[number];

export const ATTENTION_CODES = [
  "execution_failure", // deterministic / high
  "source_field_conflict", // deterministic / medium
  "unsupported_adapter_coverage", // informational / low
  "unanchored_time_present", // informational / low
] as const;
export type AttentionCode = (typeof ATTENTION_CODES)[number];
/** v1 admits deterministic|informational only (inferred attention is unconstructible). */
export const ATTENTION_CLASS_BY_CODE: Record<AttentionCode, "deterministic" | "informational"> = {
  execution_failure: "deterministic",
  source_field_conflict: "deterministic",
  unsupported_adapter_coverage: "informational",
  unanchored_time_present: "informational",
};
export const ATTENTION_SEVERITY_BY_CODE: Record<AttentionCode, "high" | "medium" | "low"> = {
  execution_failure: "high",
  source_field_conflict: "medium",
  unsupported_adapter_coverage: "low",
  unanchored_time_present: "low",
};
export interface AttentionItemV1 {
  class: "deterministic" | "informational";
  severity: "high" | "medium" | "low";
  code: AttentionCode;
  evidence: EvidenceRef;
}

export interface DimensionStates {
  states: Record<string, EvidenceRef>;
  assessable: boolean;
  note?: "success_may_be_hook_inferred";
}
export interface EvidenceCompositionV1 {
  execution: DimensionStates; // note always attached
  decision: DimensionStates;
  normalization: DimensionStates;
  correlation_quality: { assessable: false; reason: "not_assessable_from_cloud_evidence" }; // wholly unassessable in v1
  source_provenance: DimensionStates;
  arrival_finality: {
    assessable: true;
    orphan_states: Record<string, EvidenceRef>; // orphan_reason enum counts + no_orphan_flag
    local_only: { assessable: false; reason: "not_assessable_from_cloud_evidence" }; // late/abandoned/journal boundary
  };
  time_anchoring: DimensionStates; // occurred_anchored | observed_only | unanchored
  evidence_conflict: {
    states: Record<string, EvidenceRef>; // none | conflict_present | producer_contradiction
    by_field: Record<string, number>; // allowlisted names + "other"
    invalid_row: InvalidRowEvidenceRef; // Invalid rows surface in dim 8 via arrival-id refs
    assessable: true;
  };
}

export interface ProjectionDerivedSummaryV1 {
  invalid_rows: { count: number; evidence: InvalidRowEvidenceRef };
  execution: { outcomes: Record<ExecutionStatusV1, EvidenceRef>; task_outcome: "not_derivable" };
  decisions: { accepted: EvidenceRef; denied: EvidenceRef; causal_note: "co_occurrence_only" };
  actions: {
    tool_calls: EvidenceRef;
    by_family: { entries: { family: string; calls: number }[]; total_families: number; truncated: boolean };
    write_tool_calls_with_success_status: EvidenceRef;
    mcp_named_tool_calls: EvidenceRef;
    targets_sample: string[];
    consequence: "not_derivable";
  };
  descriptors:
    | { phases: { index: number; families: string[]; activity_span: EvidenceRef }[]; total_phases: number; truncated: boolean; classification: "inferred_low_confidence" }
    | Unavailable;
  delegation: {
    subagents: { agent_id_short: string; started: EvidenceRef; stopped: EvidenceRef | Unavailable }[];
    total_subagents: number;
    truncated: boolean;
    unattributed_lifecycle: EvidenceRef;
  };
  critical_moments: {
    items: { kind: CriticalKind; event_id: string; effective_time: string | null; is_anchored: boolean }[];
    total_matching: number;
    truncated: boolean;
  };
  attention: AttentionItemV1[];
  evidence: EvidenceCompositionV1;
}

export interface SessionSummaryV1 {
  schema_version: typeof SUMMARY_SCHEMA_VERSION;
  derivation_version: string;
  input_contract: typeof SUMMARY_INPUT_CONTRACT;
  session_id: string;
  input_watermark: { max_arrival_id: string | null; total_rows: number; matching_activity_count: number };
  aggregation: { scope: "retained_window"; extraction_complete: boolean; row_limit_hit: boolean; foreign_contract_rows: number };
  title: { source: "none" };
  observation: {
    first_activity_observed_at: string | null;
    last_activity_observed_at: string | null;
    session_start: EvidenceRef | Unavailable;
  };
  derived: ProjectionDerivedSummaryV1 | Unavailable;
}

// ---------------------------------------------------------------------------
// zod mirror (strict at every level; forbidden keys are structurally absent)
// ---------------------------------------------------------------------------
const hex32 = z.string().regex(/^[0-9a-f]{32}$/);
const bigintText = z.string().regex(/^\d{1,19}$/);
const unavailableSchema = z.object({ available: z.literal(false), reason: z.enum(UNAVAILABLE_REASONS) }).strict();
const CANON_TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}:?\d{2}|Z)$/;
const CANON_CONTROL_RE = /[\u0000-\u001f\u007f]/;
/**
 * One shared safe-basename predicate used by both construction inputs and the
 * zod output mirror: basename-shaped (no separators/traversal), control-free,
 * bounded, and never secret-shaped (the established containsSecret policy).
 */
export const isSafeBasenameDisplay = (v: string): boolean =>
  v.length > 0 && v.length <= 256 && !/[\\/]/.test(v) && !v.includes("..") && !CANON_CONTROL_RE.test(v) && !containsSecret(v);
const safeDisplayString = z.string().refine(isSafeBasenameDisplay, "display values must be safe basename-shaped strings (no paths, controls, or secret shapes)");
const evidenceRefSchema = z
  .object({ exemplar_event_ids: z.array(hex32).max(EXEMPLAR_CAP), count: z.number().int().nonnegative(), links_complete: z.boolean() })
  .strict()
  .refine((r) => r.count >= r.exemplar_event_ids.length, "count must cover the exemplars")
  .refine((r) => r.links_complete === (r.count === r.exemplar_event_ids.length), "links_complete must equal count===exemplars");
const invalidRowRefSchema = z
  .object({ exemplar_arrival_ids: z.array(bigintText).max(EXEMPLAR_CAP), count: z.number().int().nonnegative(), links_complete: z.boolean() })
  .strict()
  .refine((r) => r.count >= r.exemplar_arrival_ids.length, "count must cover the exemplars")
  .refine((r) => r.links_complete === (r.count === r.exemplar_arrival_ids.length), "links_complete must be honest");
/** Closed-key dimension builder: invented states are unrepresentable. */
const closedStates = (stateKeys: readonly string[], note?: true) =>
  z
    .object({
      states: z.object(Object.fromEntries(stateKeys.map((k) => [k, evidenceRefSchema]))).strict(),
      assessable: z.literal(true),
      ...(note ? { note: z.literal("success_may_be_hook_inferred") } : {}),
    })
    .strict();
const attentionSchema = z
  .object({ class: z.enum(["deterministic", "informational"]), severity: z.enum(["high", "medium", "low"]), code: z.enum(ATTENTION_CODES), evidence: evidenceRefSchema })
  .strict()
  .refine((a) => a.class === ATTENTION_CLASS_BY_CODE[a.code] && a.severity === ATTENTION_SEVERITY_BY_CODE[a.code], "class/severity must match the fixed code map");

const derivedSchema = z
  .object({
    invalid_rows: z.object({ count: z.number().int().nonnegative(), evidence: invalidRowRefSchema }).strict(),
    execution: z
      .object({
        outcomes: z.object(Object.fromEntries(EXECUTION_STATUSES.map((s) => [s, evidenceRefSchema])) as Record<ExecutionStatusV1, typeof evidenceRefSchema>).strict(),
        task_outcome: z.literal("not_derivable"),
      })
      .strict(),
    decisions: z.object({ accepted: evidenceRefSchema, denied: evidenceRefSchema, causal_note: z.literal("co_occurrence_only") }).strict(),
    actions: z
      .object({
        tool_calls: evidenceRefSchema,
        by_family: z
          .object({ entries: z.array(z.object({ family: z.string().max(128), calls: z.number().int().positive() }).strict()).max(FAMILY_CAP), total_families: z.number().int().nonnegative(), truncated: z.boolean() })
          .strict(),
        write_tool_calls_with_success_status: evidenceRefSchema,
        mcp_named_tool_calls: evidenceRefSchema,
        targets_sample: z.array(safeDisplayString).max(TARGET_SAMPLE_CAP),
        consequence: z.literal("not_derivable"),
      })
      .strict(),
    descriptors: z.union([
      z
        .object({
          phases: z.array(z.object({ index: z.number().int().nonnegative(), families: z.array(z.string().max(128)).min(1), activity_span: evidenceRefSchema }).strict()).max(PHASE_CAP),
          total_phases: z.number().int().nonnegative(),
          truncated: z.boolean(),
          classification: z.literal("inferred_low_confidence"),
        })
        .strict(),
      unavailableSchema,
    ]),
    delegation: z
      .object({
        subagents: z.array(z.object({ agent_id_short: z.string().max(8), started: evidenceRefSchema, stopped: z.union([evidenceRefSchema, unavailableSchema]) }).strict()).max(SUBAGENT_CAP),
        total_subagents: z.number().int().nonnegative(),
        truncated: z.boolean(),
        unattributed_lifecycle: evidenceRefSchema,
      })
      .strict(),
    critical_moments: z
      .object({
        items: z.array(z.object({ kind: z.enum(CRITICAL_KINDS), event_id: hex32, effective_time: z.string().regex(CANON_TS_RE).nullable(), is_anchored: z.boolean() }).strict()).max(MOMENT_CAP),
        total_matching: z.number().int().nonnegative(),
        truncated: z.boolean(),
      })
      .strict(),
    attention: z.array(attentionSchema).max(16),
    evidence: z
      .object({
        execution: closedStates(EXECUTION_STATUSES, true),
        decision: closedStates(["accepted", "denied", "unavailable", "not_applicable"]),
        normalization: closedStates(["parsed", "partial", "unsupported", "parse_error"]),
        correlation_quality: z.object({ assessable: z.literal(false), reason: z.literal("not_assessable_from_cloud_evidence") }).strict(),
        source_provenance: closedStates(["joined", "otel_only", "hook_only"]),
        arrival_finality: z
          .object({
            assessable: z.literal(true),
            orphan_states: z.object(Object.fromEntries(["hook_only", "otel_only", "no_post_event", "no_decision", "no_orphan_flag"].map((k) => [k, evidenceRefSchema]))).strict(),
            local_only: z.object({ assessable: z.literal(false), reason: z.literal("not_assessable_from_cloud_evidence") }).strict(),
          })
          .strict(),
        time_anchoring: closedStates(["occurred_anchored", "observed_only", "unanchored"]),
        evidence_conflict: z
          .object({
            states: z.object(Object.fromEntries(["none", "conflict_present", "producer_contradiction"].map((k) => [k, evidenceRefSchema]))).strict(),
            by_field: z.record(z.number().int().positive()).refine(
              (m) => Object.keys(m).every((k) => (CONFLICT_FIELD_ALLOWLIST as readonly string[]).includes(k) || k === "other"),
              "by_field keys must be the seven allowlisted names or other"
            ),
            invalid_row: invalidRowRefSchema,
            assessable: z.literal(true),
          })
          .strict(),
      })
      .strict(),
  })
  .strict()
  .refine(
    (d) => d.actions.by_family.total_families >= d.actions.by_family.entries.length && d.actions.by_family.truncated === (d.actions.by_family.total_families > d.actions.by_family.entries.length),
    "by_family total/truncation honesty"
  )
  .refine((d) => d.critical_moments.total_matching >= d.critical_moments.items.length && d.critical_moments.truncated === (d.critical_moments.total_matching > d.critical_moments.items.length), "moments truncation honesty")
  .refine((d) => d.delegation.total_subagents >= d.delegation.subagents.length && d.delegation.truncated === (d.delegation.total_subagents > d.delegation.subagents.length), "delegation total/truncation honesty")
  .refine(
    (d) =>
      !("phases" in (d.descriptors as object)) ||
      ((d.descriptors as { total_phases: number; phases: unknown[] }).total_phases >= (d.descriptors as { phases: unknown[] }).phases.length &&
        (d.descriptors as { truncated: boolean; total_phases: number; phases: unknown[] }).truncated === ((d.descriptors as { total_phases: number; phases: unknown[] }).total_phases > (d.descriptors as { phases: unknown[] }).phases.length)),
    "descriptor total/truncation honesty"
  )
  .refine((d) => d.invalid_rows.count === d.invalid_rows.evidence.count && d.invalid_rows.count === d.evidence.evidence_conflict.invalid_row.count, "invalid-row counts must agree across the contract");

export const sessionSummaryV1Schema = z
  .object({
    schema_version: z.literal(SUMMARY_SCHEMA_VERSION),
    derivation_version: z.string().regex(/^\d+\.\d+\.\d+$/),
    input_contract: z.literal(SUMMARY_INPUT_CONTRACT),
    session_id: z.string().min(1).max(64),
    input_watermark: z
      .object({ max_arrival_id: bigintText.nullable(), total_rows: z.number().int().nonnegative(), matching_activity_count: z.number().int().nonnegative() })
      .strict(),
    aggregation: z
      .object({ scope: z.literal("retained_window"), extraction_complete: z.boolean(), row_limit_hit: z.boolean(), foreign_contract_rows: z.number().int().nonnegative() })
      .strict(),
    title: z.object({ source: z.literal("none") }).strict(),
    observation: z
      .object({
        first_activity_observed_at: z.string().regex(CANON_TS_RE).nullable(),
        last_activity_observed_at: z.string().regex(CANON_TS_RE).nullable(),
        session_start: z.union([evidenceRefSchema, unavailableSchema]),
      })
      .strict(),
    derived: z.union([derivedSchema, unavailableSchema]),
  })
  .strict()
  .refine((s) => s.aggregation.extraction_complete === !s.aggregation.row_limit_hit, "extraction_complete must equal !row_limit_hit")
  .refine(
    (s) =>
      !s.aggregation.row_limit_hit ||
      (isUnavailable(s.derived) && s.derived.reason === "extraction_incomplete" && isUnavailable(s.observation.session_start) && s.observation.session_start.reason === "extraction_incomplete"),
    "a capped summary must degrade derived AND session_start to extraction_incomplete"
  )
  .refine((s) => s.aggregation.row_limit_hit || !isUnavailable(s.derived) || s.derived.reason !== "extraction_incomplete", "an uncapped summary cannot claim extraction_incomplete")
  .refine((s) => (s.input_watermark.max_arrival_id === null) === (s.input_watermark.total_rows === 0), "null watermark iff empty set")
  .refine((s) => (s.observation.first_activity_observed_at === null) === (s.input_watermark.total_rows === 0) && (s.observation.last_activity_observed_at === null) === (s.input_watermark.total_rows === 0), "null observation timestamps iff empty set")
  .refine((s) => s.input_watermark.matching_activity_count === s.input_watermark.total_rows - s.aggregation.foreign_contract_rows, "watermark arithmetic: matching = total - foreign")
  .refine((s) => s.input_watermark.matching_activity_count >= 0 && s.aggregation.foreign_contract_rows <= s.input_watermark.total_rows, "foreign rows cannot exceed the total");
