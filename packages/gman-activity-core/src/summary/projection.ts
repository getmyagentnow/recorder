// Strict projection parser — the one validation/sanitization boundary between
// the extraction RPC's minimal projection and semantic derivation. Fail-closed: a secret-pattern, absolute/UNC/traversal path,
// control characters, over-length value, out-of-enum value, or structural
// violation in any field makes the whole row invalid — counted and referenced
// by its server-authored arrival id, never repaired into evidence. Raw
// projection types are module-private: derivation is reachable only through
// parseSummaryProjectionV1 (the chokepoint).
import { containsSecret } from "../normalize/privacy";
import { SUMMARY_INPUT_CONTRACT } from "./types";

const HEX32 = /^[0-9a-f]{32}$/;
const BIGINT_TEXT = /^\d{1,19}$/;
const ACTIVITY_TYPES = new Set(["session.start", "prompt.submit", "llm.request", "tool.call", "subagent.lifecycle", "subagent.summary", "capture.gap"]);
const EXEC = new Set(["success", "failure", "denied", "timeout", "cancelled", "unknown", "not_applicable"]);
const NORM = new Set(["parsed", "partial", "unsupported", "parse_error"]);
const ORPHAN = new Set(["hook_only", "otel_only", "no_post_event", "no_decision"]);
const SUB_PHASE = new Set(["start", "stop"]);
const CONFLICT_NAME_MAX = 64;
const CONFLICT_LEN_MAX = 16;

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const unsafePath = (s: string): boolean =>
  s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith("\\\\") || s.includes("..");
const badString = (s: string, max: number): boolean =>
  s.length > max || CONTROL_RE.test(s) || containsSecret(s) || unsafePath(s);

/** Validated per-activity projection row (post-boundary; safe for derivation). */
export interface ValidatedProjectionRow {
  event_id: string;
  arrival_id: string;
  is_anchored: boolean;
  effective_time: string | null;
  has_valid_occurred_time: boolean;
  activity_type: string;
  execution_status: string;
  normalization_status: string;
  decision?: "accept" | "reject";
  orphan_reason?: string;
  provenance_otel: boolean;
  provenance_hook: boolean;
  conflict_field_names: string[]; // validated, ≤16
  tool_name?: string;
  tool_target?: string;
  tool_is_mcp?: boolean;
  agent_id?: string;
  subagent_phase?: "start" | "stop";
}

export interface ParsedProjection {
  valid: ValidatedProjectionRow[]; // contract-matching, presentation order preserved
  invalidCount: number; // every invalid row, addressable or not
  invalidArrivalIds: string[]; // Only server-addressable (validated bigint text) ids, presentation order
  foreignRowsInProjection: number;
}

const optStr = (v: unknown, max: number): { ok: true; val?: string } | { ok: false } => {
  if (v === undefined || v === null) return { ok: true };
  if (typeof v !== "string" || v.length === 0 || badString(v, max)) return { ok: false };
  return { ok: true, val: v };
};

// Exact key set of the projection object. A row
// carrying any other key — e.g. a raw/secret side-channel — is invalid.
const PROJECTION_KEYS = new Set([
  "event_id_candidate",
  "arrival_id",
  "arrival_at",
  "is_anchored",
  "effective_time",
  "has_valid_occurred_time",
  "activity_type",
  "execution_status",
  "normalization_status",
  "decision",
  "orphan_reason",
  "provenance_otel",
  "provenance_hook",
  "conflict_meta",
  "tool_name",
  "tool_target",
  "tool_is_mcp",
  "agent_id",
  "subagent_phase",
  "schema_version_candidate",
]);
const CONFLICT_META_KEYS = new Set(["kind", "length", "values"]);
// DB-authored timestamps (arrival_at, effective_time) must be strict
// RFC3339-with-timezone strings — the same shape dev.safe_ts emits.
const TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}:?\d{2}|Z)$/;
/** Validated-then-reduced presentation form: basename only (contract targets rule). */
export const basenameOf = (validRelativeTarget: string): string => {
  const parts = validRelativeTarget.split(/[\\/]/).filter((p) => p.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : validRelativeTarget;
};

function parseRow(o: unknown): { state: "valid"; row: ValidatedProjectionRow } | { state: "foreign"; arrivalId: string | null } | { state: "invalid"; arrivalId: string | null } {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return { state: "invalid", arrivalId: null };
  const r = o as Record<string, unknown>;
  const arrivalId = typeof r.arrival_id === "string" && BIGINT_TEXT.test(r.arrival_id) ? r.arrival_id : null;
  const invalid = { state: "invalid" as const, arrivalId };
  if (arrivalId === null) return invalid;
  // Exact key set: any unknown key (a raw/secret side-channel) invalidates the row.
  for (const k of Object.keys(r)) if (!PROJECTION_KEYS.has(k)) return invalid;
  // Foreign partition (a foreign row is excluded, not invalid).
  if (r.schema_version_candidate !== SUMMARY_INPUT_CONTRACT) return { state: "foreign", arrivalId };
  if (typeof r.event_id_candidate !== "string" || !HEX32.test(r.event_id_candidate)) return invalid;
  if (typeof r.arrival_at !== "string" || !TS_RE.test(r.arrival_at)) return invalid; // DB-authored, must be present and well-shaped
  if (typeof r.is_anchored !== "boolean") return invalid;
  if (r.effective_time !== null && r.effective_time !== undefined && (typeof r.effective_time !== "string" || !TS_RE.test(r.effective_time))) return invalid;
  if (typeof r.has_valid_occurred_time !== "boolean") return invalid;
  if (r.is_anchored && (r.effective_time === null || r.effective_time === undefined)) return invalid; // anchored requires a DB effective time
  if (typeof r.activity_type !== "string" || !ACTIVITY_TYPES.has(r.activity_type)) return invalid;
  if (typeof r.execution_status !== "string" || !EXEC.has(r.execution_status)) return invalid;
  if (typeof r.normalization_status !== "string" || !NORM.has(r.normalization_status)) return invalid;
  let decision: "accept" | "reject" | undefined;
  if (r.decision !== undefined && r.decision !== null) {
    if (r.decision !== "accept" && r.decision !== "reject") return invalid;
    decision = r.decision;
  }
  let orphan: string | undefined;
  if (r.orphan_reason !== undefined && r.orphan_reason !== null) {
    if (typeof r.orphan_reason !== "string" || !ORPHAN.has(r.orphan_reason)) return invalid;
    orphan = r.orphan_reason;
  }
  if (typeof r.provenance_otel !== "boolean" || typeof r.provenance_hook !== "boolean") return invalid;
  if (!r.provenance_otel && !r.provenance_hook) return invalid; // schema requires the object; neither-source is structurally impossible
  // conflict_meta: structural, never a valid-looking truncation.
  const cm = r.conflict_meta as Record<string, unknown> | undefined;
  let conflictNames: string[] = [];
  // conflict_meta is required on matching rows and discriminated per variant
  //: `absent` carries no array members; `array` carries exactly
  // length+values; anything else is invalid.
  {
    if (cm === undefined || cm === null) return invalid;
    if (typeof cm !== "object" || Array.isArray(cm)) return invalid;
    for (const k of Object.keys(cm)) if (!CONFLICT_META_KEYS.has(k)) return invalid; // exact keys here too
    if (cm.kind === "absent") {
      if ("length" in cm || "values" in cm) return invalid; // absent variant has NO array members
      conflictNames = [];
    } else if (cm.kind === "array") {
      if (typeof cm.length !== "number" || !Number.isInteger(cm.length) || cm.length < 0) return invalid;
      if (cm.length > CONFLICT_LEN_MAX) return invalid; // oversized ⇒ invalid, never truncated-looking
      const vals = cm.values;
      if (!Array.isArray(vals) || vals.length !== cm.length) return invalid;
      for (const v of vals) {
        // Conflict names pass the same fail-closed string policy as every other slot.
        if (typeof v !== "string" || v.length === 0 || badString(v, CONFLICT_NAME_MAX)) return invalid;
      }
      conflictNames = vals as string[];
    } else return invalid; // "not_array" or anything else is a structural violation
  }
  const toolName = optStr(r.tool_name, 128);
  const toolTarget = optStr(r.tool_target, 256);
  const agentId = optStr(r.agent_id, 64);
  if (!toolName.ok || !toolTarget.ok || !agentId.ok) return invalid;
  let toolIsMcp: boolean | undefined;
  if (r.tool_is_mcp !== undefined && r.tool_is_mcp !== null) {
    if (typeof r.tool_is_mcp !== "boolean") return invalid;
    toolIsMcp = r.tool_is_mcp;
  }
  let phase: "start" | "stop" | undefined;
  if (r.activity_type === "subagent.lifecycle") {
    // A lifecycle row without a valid phase is invalid — it can
    // never silently create a subagent entry.
    if (typeof r.subagent_phase !== "string" || !SUB_PHASE.has(r.subagent_phase)) return invalid;
    phase = r.subagent_phase as "start" | "stop";
  } else if (r.subagent_phase !== undefined && r.subagent_phase !== null) {
    return invalid; // a phase on a non-lifecycle row is a producer shape violation
  }
  return {
    state: "valid",
    row: {
      event_id: r.event_id_candidate,
      arrival_id: arrivalId,
      is_anchored: r.is_anchored,
      effective_time: (r.effective_time as string | null) ?? null,
      has_valid_occurred_time: r.has_valid_occurred_time,
      activity_type: r.activity_type,
      execution_status: r.execution_status,
      normalization_status: r.normalization_status,
      ...(decision !== undefined ? { decision } : {}),
      ...(orphan !== undefined ? { orphan_reason: orphan } : {}),
      provenance_otel: r.provenance_otel,
      provenance_hook: r.provenance_hook,
      conflict_field_names: conflictNames,
      ...(toolName.val !== undefined ? { tool_name: toolName.val } : {}),
      ...(toolTarget.val !== undefined ? { tool_target: toolTarget.val } : {}),
      ...(toolIsMcp !== undefined ? { tool_is_mcp: toolIsMcp } : {}),
      ...(agentId.val !== undefined ? { agent_id: agentId.val } : {}),
      ...(phase !== undefined ? { subagent_phase: phase } : {}),
    },
  };
}

/** The chokepoint: derivation consumes only this function's output. Never throws on producer data. */
export function parseSummaryProjectionV1(activities: unknown[]): ParsedProjection {
  const valid: ValidatedProjectionRow[] = [];
  const invalidArrivalIds: string[] = [];
  let invalidCount = 0;
  let foreign = 0;
  for (const o of activities) {
    const res = parseRow(o);
    if (res.state === "valid") valid.push(res.row);
    else if (res.state === "foreign") foreign += 1;
    else {
      invalidCount += 1;
      if (res.arrivalId !== null) invalidArrivalIds.push(res.arrivalId); // an unaddressable row is counted, never fake-linked
    }
  }
  return { valid, invalidCount, invalidArrivalIds, foreignRowsInProjection: foreign };
}
