// Canonical gman.activity.v1 envelope — framework-neutral, metadata-only.
import { z } from "zod";
import { COMMAND_CATEGORIES, type CommandCategory } from "../normalize/command-category";
import { RISK_FLAGS, type RiskFlag } from "../risk";

export type ExecutionStatus =
  | "success"
  | "failure"
  | "denied"
  | "timeout"
  | "cancelled"
  | "unknown"
  | "not_applicable";

export type NormalizationStatus = "parsed" | "partial" | "unsupported" | "parse_error";

export type ActivityType =
  | "session.start"
  | "prompt.submit"
  | "llm.request"
  | "tool.call"
  | "subagent.lifecycle"
  | "subagent.summary"
  | "capture.gap";

export type OrphanReason = "hook_only" | "otel_only" | "no_post_event" | "no_decision";

export interface UnknownFieldName {
  name: string;
  type: "string" | "number" | "boolean" | "object" | "array" | "null";
}

export interface AgentActivityV1 {
  schema_version: "gman.activity.v1";
  event_id: string;
  activity_type: ActivityType;
  source: {
    provider: string;
    source_session_id: string;
    source_schema?: string;
    source_version?: string;
    source_event_type?: string;
  };
  occurred_at: string | null;
  observed_at: string | null;
  /**
   * Source ordinal evidence — the provider's own `event.sequence`, not GMAN's
   * presentation order (that is derived downstream from occurred_at/observed_at).
   *  - `number` (incl. a legitimate `0`) = an available source ordinal.
   *  - `null` = valid but unavailable (hook-only activity, or a joined activity
   *    with no valid contributing source ordinal). Never fabricated.
   * Not unique across resume/compact/subagent streams, so it drives neither
   * ordering nor duplicate detection — it is evidence only.
   */
  sequence: number | null;
  execution_status: ExecutionStatus;
  normalization_status: NormalizationStatus;
  correlation: {
    prompt_id?: string;
    tool_use_id?: string;
    trace_id?: string;
    span_id?: string;
    parent_span_id?: string;
    agent_id?: string;
  };
  provenance: {
    otel: boolean;
    hook: boolean;
    normalizer_version: string;
    orphan_reason?: OrphanReason;
    conflict_fields?: string[];
  };
  content_scope: "metadata_only";
  tool?: {
    name: string;
    is_mcp: boolean;
    mcp_server?: string;
    target?: string;
    input_bytes?: number;
    output_bytes?: number;
    duration_ms?: number;
    decision?: { decision: "accept" | "reject"; source: string };
    error_kind?: "tool_error" | "interrupt";
    /** Shell tools only: the exit code, when Claude Code reported one (0-255). */
    exit_code?: number;
    /** Shell tools only: what kind of command ran, classified on the recording machine. */
    command_category?: CommandCategory;
    /** Local session files only: why this call is worth a look. Never in a record sent to another sink. */
    flags?: RiskFlag[];
  };
  llm?: {
    model: string;
    input_tokens?: number;
    output_tokens?: number;
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
    cost_usd?: number;
    duration_ms?: number;
    request_id?: string;
    attempt?: number;
  };
  subagent?: {
    agent_type?: string;
    agent_id?: string;
    phase?: "start" | "stop";
    total_tokens?: number;
    total_tool_uses?: number;
    duration_ms?: number;
  };
  session?: {
    session_source?: "startup" | "resume" | "clear" | "compact" | "fork" | "unknown";
    cwd_present: boolean;
    duplicates_collapsed: number;
    /** The git repository the session started in. See RepoRef. */
    repo?: RepoRef;
  };
  privacy: {
    stripped_fields: string[];
    preview_state: "absent" | "allowlisted" | "redacted";
    paths: "relative" | "basename_only" | "absent";
  };
  unknown_field_names?: UnknownFieldName[];
  raw_ref?: { capture_id: string; record_index: number };
}

/**
 * The git repository and branch a session started in. `id` and `branch_id` are
 * keyed HMACs (32 lowercase hex characters) that group sessions without naming
 * the repository. `name` and `branch` are the plain values; they are kept for
 * sinks on the recording machine and sent elsewhere only when the user opts in.
 */
export interface RepoRef {
  id: string;
  branch_id?: string;
  name?: string;
  branch?: string;
}

export interface NormalizationReport {
  records_in: { otel_logs: number; otel_spans: number; hooks: number };
  activities_out: number;
  joined_tool_calls: number;
  orphans: Partial<Record<OrphanReason, number>>;
  duplicates_collapsed: number;
  quarantined_parse_errors: number;
  unsupported_events: number;
  dropped_meta: number;
  foreign_session_records: number;
  stripped_field_total: number;
  redacted_values: number;
  conflicts: number;
  unknown_fields_recorded: number;
  // Record-fate accounting (internal only; not part of the persisted gman.activity.v1
  // cloud contract, not sent to the gateway). Conservation is over admitted received records:
  //   records_received === Σ dispositions. `activities_out`/dedupe/joins are independent.
  dispositions: {
    mapped: number;
    auxiliary_joined: number;
    operational: number;
    meta_ignored: number;
    unsupported: number;
    malformed: number;
  };
  records_received: number;
  /** otel-span duplicates deliberately folded into an existing tool.call (adapter health). */
  folded_source_duplicates: number;
  /** mutually-exclusive quality facts about `unsupported` llm_response records (counts only). */
  correlation_quality: { incomplete: number; ambiguous: number; uncheckable: number };
}

export interface NormalizedSession {
  schema_version: "gman.activity.v1";
  source: { provider: string; source_session_id: string };
  activities: AgentActivityV1[];
  report: NormalizationReport;
}

/**
 * Multi-session input is normalized into all its sessions.
 * No session is ever selected by majority vote or silently discarded.
 * Sessionless quarantine records live under the "unattributed" session when
 * more than one real session is present.
 */
export interface NormalizedBatch {
  schema_version: "gman.activity.v1";
  sessions: NormalizedSession[];
}

// ---------------------------------------------------------------------------
// zod schema (round-trip validation in tests; not on the hot path for trusted output)
// ---------------------------------------------------------------------------

const unknownFieldName = z.object({
  name: z.string(),
  type: z.enum(["string", "number", "boolean", "object", "array", "null"]),
});

const HMAC_ID = /^[0-9a-f]{32}$/;
export const repoRefSchema = z
  .object({
    id: z.string().regex(HMAC_ID),
    branch_id: z.string().regex(HMAC_ID).optional(),
    name: z.string().min(1).max(128).optional(),
    branch: z.string().min(1).max(128).optional(),
  })
  .strict();

export const agentActivitySchema = z
  .object({
    schema_version: z.literal("gman.activity.v1"),
    event_id: z.string().min(8),
    activity_type: z.enum([
      "session.start",
      "prompt.submit",
      "llm.request",
      "tool.call",
      "subagent.lifecycle",
      "subagent.summary",
      "capture.gap",
    ]),
    source: z.object({
      provider: z.string().min(1),
      source_session_id: z.string().min(1),
      source_schema: z.string().optional(),
      source_version: z.string().optional(),
      source_event_type: z.string().optional(),
    }),
    occurred_at: z.string().nullable(),
    observed_at: z.string().nullable(),
    // .safe() bounds to ±(2^53-1): an out-of-safe-range ordinal (rounded int64) is not a
    // representable source ordinal and must never validate as one.
    sequence: z.number().int().nonnegative().safe().nullable(),
    execution_status: z.enum([
      "success",
      "failure",
      "denied",
      "timeout",
      "cancelled",
      "unknown",
      "not_applicable",
    ]),
    normalization_status: z.enum(["parsed", "partial", "unsupported", "parse_error"]),
    correlation: z.object({
      prompt_id: z.string().optional(),
      tool_use_id: z.string().optional(),
      trace_id: z.string().optional(),
      span_id: z.string().optional(),
      parent_span_id: z.string().optional(),
      agent_id: z.string().optional(),
    }),
    provenance: z.object({
      otel: z.boolean(),
      hook: z.boolean(),
      normalizer_version: z.string(),
      orphan_reason: z.enum(["hook_only", "otel_only", "no_post_event", "no_decision"]).optional(),
      conflict_fields: z.array(z.string()).optional(),
    }),
    content_scope: z.literal("metadata_only"),
    tool: z
      .object({
        name: z.string(),
        is_mcp: z.boolean(),
        mcp_server: z.string().optional(),
        target: z.string().optional(),
        input_bytes: z.number().optional(),
        output_bytes: z.number().optional(),
        duration_ms: z.number().optional(),
        decision: z
          .object({ decision: z.enum(["accept", "reject"]), source: z.string() })
          .optional(),
        error_kind: z.enum(["tool_error", "interrupt"]).optional(),
        exit_code: z.number().int().min(0).max(255).optional(),
        command_category: z.enum(COMMAND_CATEGORIES).optional(),
        flags: z.array(z.enum(RISK_FLAGS)).min(1).optional(),
      })
      .optional(),
    llm: z
      .object({
        model: z.string(),
        input_tokens: z.number().optional(),
        output_tokens: z.number().optional(),
        cache_read_tokens: z.number().optional(),
        cache_creation_tokens: z.number().optional(),
        cost_usd: z.number().optional(),
        duration_ms: z.number().optional(),
        request_id: z.string().optional(),
        attempt: z.number().optional(),
      })
      .optional(),
    subagent: z
      .object({
        agent_type: z.string().optional(),
        agent_id: z.string().optional(),
        phase: z.enum(["start", "stop"]).optional(),
        total_tokens: z.number().optional(),
        total_tool_uses: z.number().optional(),
        duration_ms: z.number().optional(),
      })
      .optional(),
    session: z
      .object({
        session_source: z
          .enum(["startup", "resume", "clear", "compact", "fork", "unknown"])
          .optional(),
        cwd_present: z.boolean(),
        duplicates_collapsed: z.number().int().nonnegative(),
        repo: repoRefSchema.optional(),
      })
      .optional(),
    privacy: z.object({
      stripped_fields: z.array(z.string()),
      preview_state: z.enum(["absent", "allowlisted", "redacted"]),
      paths: z.enum(["relative", "basename_only", "absent"]),
    }),
    unknown_field_names: z.array(unknownFieldName).max(32).optional(),
    raw_ref: z
      .object({ capture_id: z.string(), record_index: z.number().int().nonnegative() })
      .optional(),
  })
  .strict();

export const NORMALIZER_VERSION = "0.2.0";
