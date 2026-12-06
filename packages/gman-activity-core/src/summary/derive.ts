// deriveSessionSummaryV1 — the only semantic constructor for gman.summary.v1
//. Pure: no
// clock, no I/O; fixed inputs produce byte-identical output. Derivation is
// unreachable without both chokepoints: the strict extraction-envelope parser
// and the strict projection parser. An inconsistent envelope fails closed
// with a typed error — never a summary.
import { parseSummaryProjectionV1, type ParsedProjection, type ValidatedProjectionRow } from "./projection";
import {
  ATTENTION_CLASS_BY_CODE,
  ATTENTION_SEVERITY_BY_CODE,
  CONFLICT_FIELD_ALLOWLIST,
  CRITICAL_KINDS,
  DERIVATION_VERSION,
  EXECUTION_STATUSES,
  EXEMPLAR_CAP,
  FAMILY_CAP,
  MOMENT_CAP,
  PHASE_CAP,
  PROJECTION_CAP,
  SUBAGENT_CAP,
  SUMMARY_INPUT_CONTRACT,
  SUMMARY_SCHEMA_VERSION,
  TARGET_SAMPLE_CAP,
  WRITE_FAMILY,
  unavailable,
  type AttentionCode,
  type AttentionItemV1,
  type CriticalKind,
  type EvidenceRef,
  type ExecutionStatusV1,
  type InvalidRowEvidenceRef,
  type ProjectionDerivedSummaryV1,
  type SessionSummaryV1,
} from "./types";

/** The one-row extraction envelope (mirror of the extraction RPC's result row). */
export interface ExtractionEnvelopeV1 {
  session_id: string;
  total_rows: number; // exact, full AGENT_ACTIVITY set (matching + foreign)
  max_arrival_id: string | null; // over the full set; null iff total_rows 0
  first_arrival_at: string | null;
  last_arrival_at: string | null;
  foreign_contract_rows: number; // exact SQL metadata (is distinct from the contract)
  projection_count: number; // Must equal activities.length
  row_limit_hit: boolean;
  activities: unknown[];
}

/** Typed fail-closed error: an inconsistent envelope can never become a summary. */
export class ExtractionInconsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtractionInconsistencyError";
  }
}

const BIGINT_TEXT = /^\d{1,19}$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}:?\d{2}|Z)$/;
const nonNegSafe = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Strict envelope validation + cross-field reconciliation. Throws typed. */
export function parseExtractionEnvelopeV1(raw: unknown): ExtractionEnvelopeV1 {
  const fail = (m: string): never => {
    throw new ExtractionInconsistencyError(m);
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("envelope is not an object");
  const e = raw as Record<string, unknown>;
  const keys = new Set(["session_id", "total_rows", "max_arrival_id", "first_arrival_at", "last_arrival_at", "foreign_contract_rows", "projection_count", "row_limit_hit", "activities"]);
  for (const k of Object.keys(e)) if (!keys.has(k)) fail(`unknown envelope key: ${k}`);
  if (typeof e.session_id !== "string" || e.session_id.length === 0 || e.session_id.length > 64) fail("session_id");
  if (!nonNegSafe(e.total_rows)) fail("total_rows");
  if (!nonNegSafe(e.foreign_contract_rows)) fail("foreign_contract_rows");
  if (!nonNegSafe(e.projection_count)) fail("projection_count");
  if (typeof e.row_limit_hit !== "boolean") fail("row_limit_hit");
  const activities = e.activities;
  if (!Array.isArray(activities)) return fail("activities");
  if (e.max_arrival_id !== null && (typeof e.max_arrival_id !== "string" || !BIGINT_TEXT.test(e.max_arrival_id))) fail("max_arrival_id");
  for (const k of ["first_arrival_at", "last_arrival_at"] as const) {
    if (e[k] !== null && (typeof e[k] !== "string" || !TS_RE.test(e[k] as string))) fail(k);
  }
  const total = e.total_rows as number;
  const foreign = e.foreign_contract_rows as number;
  const pcount = e.projection_count as number;
  if (foreign > total) fail("foreign_contract_rows exceeds total_rows");
  if (pcount !== activities.length) fail("projection_count disagrees with activities.length");
  // Null/empty relationships (empty-session algebra).
  if (total === 0) {
    if (e.max_arrival_id !== null || e.first_arrival_at !== null || e.last_arrival_at !== null) fail("empty set requires null watermark/timestamps");
    if (pcount !== 0 || (e.row_limit_hit as boolean)) fail("empty set cannot be capped or project rows");
  } else {
    if (e.max_arrival_id === null || e.first_arrival_at === null || e.last_arrival_at === null) fail("non-empty set requires watermark/timestamps");
  }
  // Cap algebra: uncapped ⇒ the projection is the full set; capped ⇒ bounded.
  if (!(e.row_limit_hit as boolean)) {
    if (pcount !== total) fail("uncapped envelope must project the full set");
  } else {
    if (total <= PROJECTION_CAP) fail("row_limit_hit with a set within the cap");
    if (pcount > PROJECTION_CAP) fail("capped projection exceeds the cap");
  }
  return e as unknown as ExtractionEnvelopeV1;
}

// ---------------------------------------------------------------------------
// Centralized bounded-reference selection: One algorithm family.
//  - "first": exemplars are the first ≤8 rows (presentation order).
//  - "span":  exemplars are first, last, then earliest-fill (activity spans).
// ---------------------------------------------------------------------------
function boundedRef(rows: ValidatedProjectionRow[], mode: "first" | "span" = "first"): EvidenceRef {
  let exemplars: ValidatedProjectionRow[];
  if (mode === "first" || rows.length <= EXEMPLAR_CAP) exemplars = rows.slice(0, EXEMPLAR_CAP);
  else {
    const chosen = [rows[0], rows[rows.length - 1]];
    for (const r of rows.slice(1, rows.length - 1)) {
      if (chosen.length >= EXEMPLAR_CAP) break;
      chosen.splice(chosen.length - 1, 0, r); // keep last at the end
    }
    exemplars = chosen;
  }
  return { exemplar_event_ids: exemplars.map((r) => r.event_id), count: rows.length, links_complete: rows.length <= EXEMPLAR_CAP };
}
const isWrite = (r: ValidatedProjectionRow): boolean =>
  r.activity_type === "tool.call" && r.tool_name !== undefined && (WRITE_FAMILY as readonly string[]).includes(r.tool_name);
const basenameOf = (t: string): string => {
  const parts = t.split(/[\\/]/).filter((p) => p.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : t;
};

export function deriveSessionSummaryV1(rawEnvelope: unknown): SessionSummaryV1 {
  const envelope = parseExtractionEnvelopeV1(rawEnvelope);
  const matching = envelope.total_rows - envelope.foreign_contract_rows;
  const base = {
    schema_version: SUMMARY_SCHEMA_VERSION,
    derivation_version: DERIVATION_VERSION,
    input_contract: SUMMARY_INPUT_CONTRACT,
    session_id: envelope.session_id,
    input_watermark: { max_arrival_id: envelope.max_arrival_id, total_rows: envelope.total_rows, matching_activity_count: matching },
    aggregation: {
      scope: "retained_window" as const,
      extraction_complete: !envelope.row_limit_hit,
      row_limit_hit: envelope.row_limit_hit,
      foreign_contract_rows: envelope.foreign_contract_rows,
    },
    title: { source: "none" as const },
  };
  if (envelope.row_limit_hit) {
    return {
      ...base,
      observation: {
        first_activity_observed_at: envelope.first_arrival_at,
        last_activity_observed_at: envelope.last_arrival_at,
        session_start: unavailable("extraction_incomplete"),
      },
      derived: unavailable("extraction_incomplete"),
    };
  }
  const parsed: ParsedProjection = parseSummaryProjectionV1(envelope.activities);
  // Uncapped reconciliation: the parser's partition must account for
  // the envelope exactly — foreign counts must agree, and every projected row
  // is matching-valid, foreign, or invalid.
  if (parsed.foreignRowsInProjection !== envelope.foreign_contract_rows) {
    throw new ExtractionInconsistencyError("projection foreign count disagrees with envelope foreign_contract_rows");
  }
  if (parsed.valid.length + parsed.invalidCount + parsed.foreignRowsInProjection !== envelope.projection_count) {
    throw new ExtractionInconsistencyError("projection partition does not sum to projection_count");
  }
  const rows = parsed.valid; // presentation order

  const contradiction = (r: ValidatedProjectionRow): boolean =>
    r.activity_type === "tool.call" &&
    ((r.decision === "reject" && r.execution_status !== "denied") || (r.decision !== "reject" && r.execution_status === "denied"));
  const contradictions = rows.filter(contradiction);
  const clean = rows.filter((r) => !contradiction(r)); // suppresses only execution/decision positive counts

  const outcomes = Object.fromEntries(
    EXECUTION_STATUSES.map((s) => [s, boundedRef(clean.filter((r) => r.execution_status === s))])
  ) as Record<ExecutionStatusV1, EvidenceRef>;

  // Decisions: eligible population is tool.call only.
  const toolCalls = rows.filter((r) => r.activity_type === "tool.call");
  const cleanToolCalls = clean.filter((r) => r.activity_type === "tool.call");
  const accepted = boundedRef(cleanToolCalls.filter((r) => r.decision === "accept"));
  const denied = boundedRef(cleanToolCalls.filter((r) => r.decision === "reject"));

  const familyMap = new Map<string, ValidatedProjectionRow[]>();
  for (const r of toolCalls) {
    if (r.tool_name === undefined) continue;
    const arr = familyMap.get(r.tool_name) ?? [];
    arr.push(r);
    familyMap.set(r.tool_name, arr);
  }
  const familiesSorted = [...familyMap.entries()]
    .map(([family, list]) => ({ family, calls: list.length }))
    .sort((a, b) => b.calls - a.calls || (a.family < b.family ? -1 : 1));
  const writeSuccess = clean.filter((r) => isWrite(r) && r.execution_status === "success");
  // Deduplicate by the validated exact target in presentation order,
  // Then render basenames — distinct paths sharing a basename stay distinct
  // selections.
  const exactTargets: string[] = [];
  for (const r of toolCalls) {
    if (r.tool_target === undefined) continue;
    if (!exactTargets.includes(r.tool_target)) exactTargets.push(r.tool_target);
    if (exactTargets.length === TARGET_SAMPLE_CAP) break;
  }
  const targets = exactTargets.map(basenameOf);

  const phases: { index: number; families: string[]; activity_span: EvidenceRef }[] = [];
  let run: ValidatedProjectionRow[] = [];
  const flush = () => {
    if (run.length > 0 && run[0].tool_name !== undefined) {
      phases.push({ index: phases.length, families: [run[0].tool_name], activity_span: boundedRef(run, "span") });
    }
    run = [];
  };
  for (const r of rows) {
    if (r.activity_type !== "tool.call" || r.tool_name === undefined) {
      flush(); // A phase is a maximal run of consecutive rows — any
      continue; // non-eligible interruption ends the run
    }
    if (run.length > 0 && run[0].tool_name !== r.tool_name) flush();
    run.push(r);
  }
  flush();

  const lifecycle = rows.filter((r) => r.activity_type === "subagent.lifecycle"); // phase-valid by the parser
  const byAgent = new Map<string, ValidatedProjectionRow[]>();
  const unattributed: ValidatedProjectionRow[] = [];
  for (const r of lifecycle) {
    if (r.agent_id === undefined) unattributed.push(r);
    else {
      const arr = byAgent.get(r.agent_id) ?? [];
      arr.push(r);
      byAgent.set(r.agent_id, arr);
    }
  }
  const subagents = [...byAgent.entries()].map(([agentId, list]) => {
    const started = list.filter((r) => r.subagent_phase === "start");
    const stopped = list.filter((r) => r.subagent_phase === "stop");
    return {
      agent_id_short: agentId.slice(0, 8),
      started: boundedRef(started),
      stopped: stopped.length > 0 ? boundedRef(stopped) : unavailable("no_supporting_evidence"),
    };
  });

  const kindOf = (r: ValidatedProjectionRow): CriticalKind | null => {
    if (contradiction(r)) return null;
    if (r.execution_status === "failure") return "failure";
    if (r.activity_type === "tool.call" && r.decision === "reject") return "denial";
    if (r.execution_status === "timeout") return "timeout";
    if (r.activity_type === "capture.gap") return "capture_coverage_record";
    if (isWrite(r) && r.execution_status === "success") return "write_success_status";
    if (r.activity_type === "subagent.lifecycle" && r.subagent_phase === "start") return "subagent_start";
    if (r.activity_type === "subagent.lifecycle" && r.subagent_phase === "stop") return "subagent_stop";
    return null;
  };
  const momentsAll = rows.flatMap((r) => {
    const kind = kindOf(r);
    return kind === null ? [] : [{ kind, event_id: r.event_id, effective_time: r.effective_time, is_anchored: r.is_anchored }];
  });
  let momentItems = momentsAll;
  let truncatedMoments = false;
  if (momentsAll.length > MOMENT_CAP) {
    truncatedMoments = true;
    const chosen = new Set<string>();
    for (const kind of CRITICAL_KINDS) {
      const ofKind = momentsAll.filter((m) => m.kind === kind);
      for (const m of [ofKind[0], ofKind[ofKind.length - 1]]) if (m) chosen.add(m.event_id);
    }
    for (const m of momentsAll) {
      if (chosen.size >= MOMENT_CAP) break;
      chosen.add(m.event_id);
    }
    momentItems = momentsAll.filter((m) => chosen.has(m.event_id)).slice(0, MOMENT_CAP);
  }

  // Conflict evidence is independent of contradictions:
  // computed over all validated rows, never the contradiction-suppressed set.
  const conflictRows = rows.filter((r) => r.conflict_field_names.length > 0);
  const byField: Record<string, number> = {};
  for (const r of conflictRows) {
    for (const name of r.conflict_field_names) {
      const key = (CONFLICT_FIELD_ALLOWLIST as readonly string[]).includes(name) ? name : "other";
      byField[key] = (byField[key] ?? 0) + 1;
    }
  }
  const anchoring = {
    occurred_anchored: boundedRef(rows.filter((r) => r.is_anchored && r.has_valid_occurred_time)),
    observed_only: boundedRef(rows.filter((r) => r.is_anchored && !r.has_valid_occurred_time)),
    unanchored: boundedRef(rows.filter((r) => !r.is_anchored)),
  };
  const normStates = {
    parsed: boundedRef(rows.filter((r) => r.normalization_status === "parsed")),
    partial: boundedRef(rows.filter((r) => r.normalization_status === "partial")),
    unsupported: boundedRef(rows.filter((r) => r.normalization_status === "unsupported")),
    parse_error: boundedRef(rows.filter((r) => r.normalization_status === "parse_error")),
  };
  const invalidRef: InvalidRowEvidenceRef = {
    exemplar_arrival_ids: parsed.invalidArrivalIds.slice(0, EXEMPLAR_CAP),
    count: parsed.invalidCount,
    links_complete: parsed.invalidCount <= EXEMPLAR_CAP && parsed.invalidArrivalIds.length === parsed.invalidCount,
  };

  const attentionCandidates: [AttentionCode, EvidenceRef][] = [
    ["execution_failure", outcomes.failure],
    ["source_field_conflict", boundedRef(conflictRows)],
    ["unsupported_adapter_coverage", normStates.unsupported],
    ["unanchored_time_present", anchoring.unanchored],
  ];
  const attention: AttentionItemV1[] = attentionCandidates
    .filter(([, e]) => e.count > 0)
    .map(([code, evidence]) => ({ class: ATTENTION_CLASS_BY_CODE[code], severity: ATTENTION_SEVERITY_BY_CODE[code], code, evidence }));

  const derived: ProjectionDerivedSummaryV1 = {
    invalid_rows: { count: parsed.invalidCount, evidence: invalidRef },
    execution: { outcomes, task_outcome: "not_derivable" },
    decisions: { accepted, denied, causal_note: "co_occurrence_only" },
    actions: {
      tool_calls: boundedRef(toolCalls),
      by_family: { entries: familiesSorted.slice(0, FAMILY_CAP), total_families: familiesSorted.length, truncated: familiesSorted.length > FAMILY_CAP },
      write_tool_calls_with_success_status: boundedRef(writeSuccess),
      mcp_named_tool_calls: boundedRef(toolCalls.filter((r) => r.tool_is_mcp === true)),
      targets_sample: targets,
      consequence: "not_derivable",
    },
    descriptors:
      phases.length === 0
        ? unavailable("no_supporting_evidence")
        : { phases: phases.slice(0, PHASE_CAP), total_phases: phases.length, truncated: phases.length > PHASE_CAP, classification: "inferred_low_confidence" },
    delegation: {
      subagents: subagents.slice(0, SUBAGENT_CAP),
      total_subagents: subagents.length,
      truncated: subagents.length > SUBAGENT_CAP,
      unattributed_lifecycle: boundedRef(unattributed),
    },
    critical_moments: { items: momentItems, total_matching: momentsAll.length, truncated: truncatedMoments },
    attention,
    evidence: {
      execution: { states: outcomes as unknown as Record<string, EvidenceRef>, assessable: true, note: "success_may_be_hook_inferred" },
      decision: {
        // Decision dimension: eligible = tool.call; the population complement is not_applicable.
        states: {
          accepted,
          denied,
          unavailable: boundedRef(cleanToolCalls.filter((r) => r.decision === undefined)),
          not_applicable: boundedRef(rows.filter((r) => r.activity_type !== "tool.call")),
        },
        assessable: true,
      },
      normalization: { states: normStates, assessable: true },
      correlation_quality: { assessable: false, reason: "not_assessable_from_cloud_evidence" },
      source_provenance: {
        states: {
          joined: boundedRef(rows.filter((r) => r.provenance_otel && r.provenance_hook)),
          otel_only: boundedRef(rows.filter((r) => r.provenance_otel && !r.provenance_hook)),
          hook_only: boundedRef(rows.filter((r) => !r.provenance_otel && r.provenance_hook)),
        },
        assessable: true,
      },
      arrival_finality: {
        assessable: true,
        orphan_states: {
          hook_only: boundedRef(rows.filter((r) => r.orphan_reason === "hook_only")),
          otel_only: boundedRef(rows.filter((r) => r.orphan_reason === "otel_only")),
          no_post_event: boundedRef(rows.filter((r) => r.orphan_reason === "no_post_event")),
          no_decision: boundedRef(rows.filter((r) => r.orphan_reason === "no_decision")),
          no_orphan_flag: boundedRef(rows.filter((r) => r.orphan_reason === undefined)),
        },
        local_only: { assessable: false, reason: "not_assessable_from_cloud_evidence" },
      },
      time_anchoring: { states: anchoring, assessable: true },
      evidence_conflict: {
        states: { none: boundedRef(rows.filter((r) => r.conflict_field_names.length === 0)), conflict_present: boundedRef(conflictRows), producer_contradiction: boundedRef(contradictions) },
        by_field: byField,
        invalid_row: invalidRef, // Invalid rows appear in dim 8, via arrival-id references
        assessable: true,
      },
    },
  };

  const sessionStarts = rows.filter((r) => r.activity_type === "session.start");
  return {
    ...base,
    observation: {
      first_activity_observed_at: envelope.first_arrival_at,
      last_activity_observed_at: envelope.last_arrival_at,
      session_start: sessionStarts.length > 0 ? boundedRef(sessionStarts) : unavailable("no_supporting_evidence"),
    },
    derived,
  };
}

export type { ParsedProjection };
