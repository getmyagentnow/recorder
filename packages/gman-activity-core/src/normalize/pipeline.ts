// Batch normalization pipeline: two-pass, explicit-identifier joins
// only, deterministic under input reordering, fail-open for data errors.
//
// - Every emitted activity passes sanitizeEmittedStrings() (central policy).
// - A hard, rechecked size budget with a guaranteed minimal fallback.
// - Sessions are explicit: normalizeAllSessions() emits every session;
//   single-session normalizeRecords() requires a target when input is
//   multi-session. No majority vote exists.

import type {
  HookRecord,
  OtelLogRecord,
  OtelSpanRecord,
  SourceRecord,
} from "../schema/source-records";
import type {
  AgentActivityV1,
  NormalizedBatch,
  NormalizedSession,
} from "../schema/activity";
import { NORMALIZER_VERSION } from "../schema/activity";
import { emptyReport } from "./counters";
import { dedupeByEventId } from "./dedupe";
import {
  assembleToolCall,
  emptyToolGroup,
  msToIso,
  nanoToIso,
  num,
  sourceSequence,
  str,
  type ToolGroup,
} from "./join";
import {
  llmRequestId,
  promptId,
  quarantineId,
  sessionStartId,
  subagentLifecycleId,
  subagentSummaryId,
  digest,
} from "./identity";
import { safeMetadataString, sanitizeEmittedStrings, strippedFrom, unknownFieldNames } from "./privacy";
import { DEFAULT_LIMITS, MIN_ACTIVITY_BYTES, type Limits } from "./limits";
import { DispositionLedger, classifyObservedEvent, recordIdentity, toolCorrelationId } from "./disposition";

const PROVIDER = "claude_code";
const OTEL_SCHEMA = "claude-code-otel/observed-2.1.167";
const HOOK_SCHEMA = "claude-code-hooks/observed-2.1.167";
const UNATTRIBUTED = "unattributed";

const LOCKED_HOOKS = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStart",
  "SubagentStop",
  "SessionStart",
]);

// Meta-event recognition now lives in the shared Seam-1 classifier (HOOK_META_EVENTS in
// disposition.ts), consumed via classifyObservedEvent — no duplicate table here.
const SESSION_SOURCES = new Set(["startup", "resume", "clear", "compact", "fork"]);

function sessionOf(r: SourceRecord): string | undefined {
  if (r.kind === "otel-log" || r.kind === "otel-span") return str(r.attrs["session.id"]);
  if (r.kind === "hook") return str(r.payload["session_id"]);
  return undefined; // quarantine records carry no session identity
}

export interface NormalizeOptions {
  limits?: Partial<Limits>;
  /** Required for single-session normalize() when input contains >1 session. */
  target_session_id?: string;
}

function resolveLimits(opts: NormalizeOptions): Limits {
  const limits: Limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  if (limits.maxActivityBytes < MIN_ACTIVITY_BYTES) {
    // Programmer error, not a data error: the minimal envelope cannot fit.
    throw new TypeError(
      `limits.maxActivityBytes (${limits.maxActivityBytes}) is below MIN_ACTIVITY_BYTES (${MIN_ACTIVITY_BYTES})`
    );
  }
  return limits;
}

function activityBytes(a: AgentActivityV1): number {
  return Buffer.byteLength(JSON.stringify(a), "utf8");
}

/**
 * Hard budget — degrade in documented steps, recheck after each, and fall
 * back to a minimal envelope that is guaranteed to fit (enforced by the
 * MIN_ACTIVITY_BYTES configuration floor).
 */
function enforceBudget(a: AgentActivityV1, maxBytes: number): AgentActivityV1 {
  if (activityBytes(a) <= maxBytes) return a;

  const degrade = () => {
    if (a.normalization_status === "parsed") a.normalization_status = "partial";
  };

  delete a.unknown_field_names;
  degrade();
  if (activityBytes(a) <= maxBytes) return a;

  if (a.tool) {
    delete a.tool.target;
    a.privacy.preview_state = "absent";
    a.privacy.paths = "absent";
  }
  if (activityBytes(a) <= maxBytes) return a;

  delete a.tool;
  delete a.llm;
  delete a.subagent;
  delete a.session;
  a.privacy.stripped_fields = [];
  delete a.provenance.conflict_fields;
  delete a.raw_ref;
  if (activityBytes(a) <= maxBytes) return a;

  // Minimal fallback envelope — every variable string already bounded by the
  // central policy; MIN_ACTIVITY_BYTES guarantees this fits.
  const minimal: AgentActivityV1 = {
    schema_version: "gman.activity.v1",
    event_id: a.event_id,
    activity_type: a.activity_type,
    source: { provider: a.source.provider, source_session_id: a.source.source_session_id },
    occurred_at: null,
    observed_at: null,
    sequence: a.sequence,
    execution_status: a.execution_status,
    normalization_status: "partial",
    correlation: {},
    provenance: {
      otel: a.provenance.otel,
      hook: a.provenance.hook,
      normalizer_version: a.provenance.normalizer_version,
    },
    content_scope: "metadata_only",
    privacy: { stripped_fields: [], preview_state: "absent", paths: "absent" },
  };
  return minimal;
}

interface Ctx {
  report: ReturnType<typeof emptyReport>;
  limits: Limits;
  session: string;
}

function base(
  ctx: Ctx,
  overrides: Partial<AgentActivityV1> &
    Pick<AgentActivityV1, "event_id" | "activity_type" | "execution_status" | "normalization_status">
): AgentActivityV1 {
  return {
    schema_version: "gman.activity.v1",
    source: { provider: PROVIDER, source_session_id: ctx.session },
    occurred_at: null,
    observed_at: null,
    // Default: no source ordinal (hook-only / quarantine). Otel-derived
    // activities override this with their own event.sequence below.
    sequence: null,
    correlation: {},
    provenance: { otel: false, hook: false, normalizer_version: NORMALIZER_VERSION },
    content_scope: "metadata_only",
    privacy: { stripped_fields: [], preview_state: "absent", paths: "absent" },
    ...overrides,
  } as AgentActivityV1;
}

function otelCommon(ctx: Ctx, rec: OtelLogRecord, consumed: Set<string>) {
  const stripped = strippedFrom(rec.attrs).sort();
  const unknowns = unknownFieldNames(rec.attrs, consumed, ctx.limits.maxUnknownFields);
  ctx.report.stripped_field_total += stripped.length;
  ctx.report.unknown_fields_recorded += unknowns.length;
  return {
    stripped,
    unknowns,
    occurred: nanoToIso(rec.time_unix_nano),
    observed: msToIso(rec.observed_at_ms),
    sequence: sourceSequence(rec.attrs["event.sequence"]),
    promptIdAttr: str(rec.attrs["prompt.id"]),
    raw_ref: { capture_id: rec.capture_id, record_index: rec.record_index },
  };
}

const PROMPT_CONSUMED = new Set(["event.name", "event.timestamp", "event.sequence", "session.id", "prompt.id", "prompt"]);
const LLM_CONSUMED = new Set([
  "event.name", "event.timestamp", "event.sequence", "session.id", "prompt.id",
  "model", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens",
  "cost_usd", "duration_ms", "request_id", "attempt",
]);
const SUBAGENT_SUMMARY_CONSUMED = new Set([
  "event.name", "event.timestamp", "event.sequence", "session.id", "prompt.id",
  "agent_type", "total_tokens", "total_tool_uses", "duration_ms",
]);
const HOOK_SESSION_CONSUMED = new Set(["hook_event_name", "session_id", "source", "permission_mode"]);
const HOOK_SUBAGENT_CONSUMED = new Set(["hook_event_name", "session_id", "agent_id", "agent_type", "permission_mode"]);

/** Normalize the records of exactly one session (plus sessionless quarantines routed here). */
function normalizeOneSession(
  sessionId: string,
  records: SourceRecord[],
  limits: Limits,
  foreignCount: number
): NormalizedSession {
  const report = emptyReport();
  report.foreign_session_records = foreignCount;

  // One-time, record-identity-keyed disposition ledger (mapped is assigned, never a residual).
  const ledger = new DispositionLedger();
  // Correlation pre-pass: request_ids present on api_request records in this normalization unit,
  // with candidate counts so an ambiguous (>1) match is never guessed (uncheckable is a finality-
  // only fact; the batch normalizer only produces incomplete/ambiguous).
  const apiRequestIds = new Map<string, number>();
  for (const r of records) {
    if (r.kind === "otel-log" && r.event_name === "api_request") {
      const rid = str(r.attrs["request_id"]);
      if (rid) apiRequestIds.set(rid, (apiRequestIds.get(rid) ?? 0) + 1);
    }
  }

  for (const r of records) {
    if (r.kind === "otel-log") report.records_in.otel_logs += 1;
    else if (r.kind === "otel-span") report.records_in.otel_spans += 1;
    else if (r.kind === "hook") report.records_in.hooks += 1;
  }

  const ctx: Ctx = { report, limits, session: sessionId };
  const activities: AgentActivityV1[] = [];
  const toolGroups = new Map<string, ToolGroup>();
  const spans: OtelSpanRecord[] = [];

  const groupFor = (id: string): ToolGroup => {
    let g = toolGroups.get(id);
    if (!g) {
      g = emptyToolGroup(id);
      toolGroups.set(id, g);
    }
    return g;
  };

  // Shared emission for a received-but-unsupported otel-log (unknown event, or an unmatched
  // assistant_response): a visible capture.gap (unsupported) with source event type + safe
  // names/types + local raw_ref. The caller owns the report/ledger accounting.
  const emitUnsupportedOtel = (r: OtelLogRecord, name: string): void => {
    const c = otelCommon(ctx, r, new Set(["event.name", "event.timestamp", "event.sequence", "session.id", "prompt.id"]));
    activities.push(
      base(ctx, {
        event_id: digest([PROVIDER, sessionId, "unsupported-otel", name, c.raw_ref.capture_id, c.raw_ref.record_index]),
        activity_type: "capture.gap",
        execution_status: "not_applicable",
        normalization_status: "unsupported",
        source: { provider: PROVIDER, source_session_id: sessionId, source_schema: OTEL_SCHEMA, source_event_type: name },
        occurred_at: c.occurred,
        observed_at: c.observed,
        sequence: c.sequence,
        provenance: { otel: true, hook: false, normalizer_version: NORMALIZER_VERSION },
        privacy: { stripped_fields: c.stripped, preview_state: "absent", paths: "absent" },
        ...(c.unknowns.length > 0 ? { unknown_field_names: c.unknowns } : {}),
        raw_ref: c.raw_ref,
      })
    );
  };

  for (const r of records) {
    if (r.kind === "quarantine") {
      report.quarantined_parse_errors += 1;
      ledger.assign(recordIdentity(r), "malformed");
      activities.push(
        base(ctx, {
          event_id: quarantineId(PROVIDER, r.capture_id, r.reason, r.record_index, r.byte_length),
          activity_type: "capture.gap",
          execution_status: "not_applicable",
          normalization_status: "parse_error",
          source: {
            provider: PROVIDER,
            source_session_id: sessionId,
            source_event_type: `quarantine:${r.reason}`,
          },
          raw_ref: { capture_id: r.capture_id, record_index: r.record_index },
        })
      );
      continue;
    }

    if (r.kind === "otel-span") {
      spans.push(r);
      continue;
    }

    if (r.kind === "otel-log") {
      const name = r.event_name;
      const idn = recordIdentity(r);
      // Family + zero-output recognition through the shared pure classifier (no duplicate
      // recognition table). Validates/correlates to assign the final disposition.
      const { family } = classifyObservedEvent(r);
      if (family === "hook_meta") {
        report.dropped_meta += 1;
        ledger.assign(idn, "meta_ignored");
        continue;
      }
      // assistant_response (auxiliary_joined on exact request_id, else unsupported)
      // and mcp_server_connection (operational) are routed out of the unsupported/capture.gap path.
      if (family === "llm_response") {
        const rid = str(r.attrs["request_id"]);
        const candidates = rid ? (apiRequestIds.get(rid) ?? 0) : 0;
        if (candidates === 1) {
          ledger.assign(idn, "auxiliary_joined"); // consumed; contributes no activity and no new field
          continue;
        }
        ledger.assign(idn, "unsupported");
        if (candidates > 1) ledger.correlationQuality.ambiguous += 1;
        else ledger.correlationQuality.incomplete += 1;
        report.unsupported_events += 1;
        emitUnsupportedOtel(r, name);
        continue;
      }
      if (family === "mcp_connection" || family === "client_operational") {
        ledger.assign(idn, "operational"); // known infrastructure event; no behavioral rail activity
        continue;
      }
      if (family === "prompt" || family === "llm_request" || family === "subagent") {
        ledger.assign(idn, "mapped"); // these families always emit exactly one mapped activity below
      }
      switch (name) {
        case "tool_decision": {
          const id = str(r.attrs["tool_use_id"]);
          if (id) { groupFor(id).otelDecision.push(r); ledger.assign(idn, "mapped"); }
          else { report.unsupported_events += 1; ledger.assign(idn, "unsupported"); }
          break;
        }
        case "tool_result": {
          const id = str(r.attrs["tool_use_id"]);
          if (id) { groupFor(id).otelResult.push(r); ledger.assign(idn, "mapped"); }
          else { report.unsupported_events += 1; ledger.assign(idn, "unsupported"); }
          break;
        }
        case "user_prompt": {
          const c = otelCommon(ctx, r, PROMPT_CONSUMED);
          const pid = c.promptIdAttr ?? "";
          activities.push(
            base(ctx, {
              event_id: promptId(PROVIDER, sessionId, pid || digest(["prompt-fallback", c.occurred])),
              activity_type: "prompt.submit",
              execution_status: "not_applicable",
              normalization_status: "parsed",
              source: { provider: PROVIDER, source_session_id: sessionId, source_schema: OTEL_SCHEMA },
              occurred_at: c.occurred,
              observed_at: c.observed,
              sequence: c.sequence,
              correlation: pid ? { prompt_id: pid } : {},
              provenance: { otel: true, hook: false, normalizer_version: NORMALIZER_VERSION },
              privacy: { stripped_fields: c.stripped, preview_state: "absent", paths: "absent" },
              ...(c.unknowns.length > 0 ? { unknown_field_names: c.unknowns } : {}),
              raw_ref: c.raw_ref,
            })
          );
          break;
        }
        case "api_request": {
          const c = otelCommon(ctx, r, LLM_CONSUMED);
          const model = str(r.attrs["model"]) ?? "unknown";
          const requestId = str(r.attrs["request_id"]);
          activities.push(
            base(ctx, {
              event_id: llmRequestId(PROVIDER, sessionId, requestId, undefined, digest([model, c.occurred])),
              activity_type: "llm.request",
              execution_status: "success",
              normalization_status: "parsed",
              source: { provider: PROVIDER, source_session_id: sessionId, source_schema: OTEL_SCHEMA },
              occurred_at: c.occurred,
              observed_at: c.observed,
              sequence: c.sequence,
              correlation: c.promptIdAttr ? { prompt_id: c.promptIdAttr } : {},
              provenance: { otel: true, hook: false, normalizer_version: NORMALIZER_VERSION },
              llm: {
                model,
                ...(num(r.attrs["input_tokens"]) !== undefined ? { input_tokens: num(r.attrs["input_tokens"]) } : {}),
                ...(num(r.attrs["output_tokens"]) !== undefined ? { output_tokens: num(r.attrs["output_tokens"]) } : {}),
                ...(num(r.attrs["cache_read_tokens"]) !== undefined ? { cache_read_tokens: num(r.attrs["cache_read_tokens"]) } : {}),
                ...(num(r.attrs["cache_creation_tokens"]) !== undefined ? { cache_creation_tokens: num(r.attrs["cache_creation_tokens"]) } : {}),
                ...(num(r.attrs["cost_usd"]) !== undefined ? { cost_usd: num(r.attrs["cost_usd"]) } : {}),
                ...(num(r.attrs["duration_ms"]) !== undefined ? { duration_ms: num(r.attrs["duration_ms"]) } : {}),
                ...(requestId ? { request_id: requestId } : {}),
                ...(num(r.attrs["attempt"]) !== undefined ? { attempt: num(r.attrs["attempt"]) } : {}),
              },
              privacy: { stripped_fields: c.stripped, preview_state: "absent", paths: "absent" },
              ...(c.unknowns.length > 0 ? { unknown_field_names: c.unknowns } : {}),
              raw_ref: c.raw_ref,
            })
          );
          break;
        }
        case "subagent_completed": {
          const c = otelCommon(ctx, r, SUBAGENT_SUMMARY_CONSUMED);
          const agentType = str(r.attrs["agent_type"]);
          activities.push(
            base(ctx, {
              event_id: subagentSummaryId(PROVIDER, sessionId, [
                agentType,
                num(r.attrs["total_tokens"]),
                num(r.attrs["total_tool_uses"]),
                num(r.attrs["duration_ms"]),
              ]),
              activity_type: "subagent.summary",
              execution_status: "not_applicable",
              normalization_status: "parsed",
              source: { provider: PROVIDER, source_session_id: sessionId, source_schema: OTEL_SCHEMA },
              occurred_at: c.occurred,
              observed_at: c.observed,
              sequence: c.sequence,
              correlation: c.promptIdAttr ? { prompt_id: c.promptIdAttr } : {},
              provenance: { otel: true, hook: false, normalizer_version: NORMALIZER_VERSION },
              subagent: {
                ...(agentType ? { agent_type: agentType } : {}),
                ...(num(r.attrs["total_tokens"]) !== undefined ? { total_tokens: num(r.attrs["total_tokens"]) } : {}),
                ...(num(r.attrs["total_tool_uses"]) !== undefined ? { total_tool_uses: num(r.attrs["total_tool_uses"]) } : {}),
                ...(num(r.attrs["duration_ms"]) !== undefined ? { duration_ms: num(r.attrs["duration_ms"]) } : {}),
              },
              privacy: { stripped_fields: c.stripped, preview_state: "absent", paths: "absent" },
              ...(c.unknowns.length > 0 ? { unknown_field_names: c.unknowns } : {}),
              raw_ref: c.raw_ref,
            })
          );
          break;
        }
        default: {
          report.unsupported_events += 1;
          ledger.assign(idn, "unsupported");
          emitUnsupportedOtel(r, name);
        }
      }
      continue;
    }

    // hook records
    const h = r as HookRecord;
    const hidn = recordIdentity(h);
    if (!LOCKED_HOOKS.has(h.event_name)) {
      report.unsupported_events += 1;
      ledger.assign(hidn, "unsupported");
      const stripped = strippedFrom(h.payload).sort();
      const unknowns = unknownFieldNames(h.payload, new Set(["hook_event_name", "session_id"]), limits.maxUnknownFields);
      report.stripped_field_total += stripped.length;
      report.unknown_fields_recorded += unknowns.length;
      activities.push(
        base(ctx, {
          event_id: digest([PROVIDER, sessionId, "unsupported-hook", h.event_name, h.capture_id, h.record_index]),
          activity_type: "capture.gap",
          execution_status: "not_applicable",
          normalization_status: "unsupported",
          source: {
            provider: PROVIDER,
            source_session_id: sessionId,
            source_schema: HOOK_SCHEMA,
            source_event_type: h.event_name,
          },
          observed_at: msToIso(h.received_at_ms),
          provenance: { otel: false, hook: true, normalizer_version: NORMALIZER_VERSION },
          privacy: { stripped_fields: stripped, preview_state: "absent", paths: "absent" },
          ...(unknowns.length > 0 ? { unknown_field_names: unknowns } : {}),
          raw_ref: { capture_id: h.capture_id, record_index: h.record_index },
        })
      );
      continue;
    }

    switch (h.event_name) {
      case "PreToolUse":
      case "PostToolUse":
      case "PostToolUseFailure": {
        const id = str(h.payload["tool_use_id"]);
        if (!id) {
          report.unsupported_events += 1;
          ledger.assign(hidn, "unsupported");
          break;
        }
        const g = groupFor(id);
        if (h.event_name === "PreToolUse") g.hookPre.push(h);
        else if (h.event_name === "PostToolUse") g.hookPost.push(h);
        else g.hookPostFailure.push(h);
        ledger.assign(hidn, "mapped");
        break;
      }
      case "SubagentStart":
      case "SubagentStop": {
        ledger.assign(hidn, "mapped");
        const agentId = str(h.payload["agent_id"]) ?? "unknown";
        const phase = h.event_name === "SubagentStart" ? ("start" as const) : ("stop" as const);
        const stripped = strippedFrom(h.payload).sort();
        const unknowns = unknownFieldNames(h.payload, HOOK_SUBAGENT_CONSUMED, limits.maxUnknownFields);
        report.stripped_field_total += stripped.length;
        report.unknown_fields_recorded += unknowns.length;
        activities.push(
          base(ctx, {
            event_id: subagentLifecycleId(PROVIDER, sessionId, agentId, phase),
            activity_type: "subagent.lifecycle",
            execution_status: "not_applicable",
            normalization_status: "parsed",
            source: { provider: PROVIDER, source_session_id: sessionId, source_schema: HOOK_SCHEMA },
            observed_at: msToIso(h.received_at_ms),
            correlation: { agent_id: agentId },
            provenance: { otel: false, hook: true, normalizer_version: NORMALIZER_VERSION },
            subagent: {
              agent_id: agentId,
              ...(str(h.payload["agent_type"]) ? { agent_type: str(h.payload["agent_type"]) } : {}),
              phase,
            },
            privacy: { stripped_fields: stripped, preview_state: "absent", paths: "absent" },
            ...(unknowns.length > 0 ? { unknown_field_names: unknowns } : {}),
            raw_ref: { capture_id: h.capture_id, record_index: h.record_index },
          })
        );
        break;
      }
      case "SessionStart": {
        ledger.assign(hidn, "mapped");
        const rawSource = str(h.payload["source"]);
        const sessionSource = rawSource && SESSION_SOURCES.has(rawSource) ? (rawSource as any) : ("unknown" as const);
        const cwdPresent = typeof h.payload["cwd"] === "string" && (h.payload["cwd"] as string).length > 0;
        const stripped = strippedFrom(h.payload).sort();
        const unknowns = unknownFieldNames(h.payload, HOOK_SESSION_CONSUMED, limits.maxUnknownFields);
        report.stripped_field_total += stripped.length;
        report.unknown_fields_recorded += unknowns.length;
        activities.push(
          base(ctx, {
            event_id: sessionStartId(PROVIDER, sessionId, sessionSource, cwdPresent, str(h.payload["permission_mode"])),
            activity_type: "session.start",
            execution_status: "not_applicable",
            normalization_status: "parsed",
            source: { provider: PROVIDER, source_session_id: sessionId, source_schema: HOOK_SCHEMA },
            observed_at: msToIso(h.received_at_ms),
            provenance: { otel: false, hook: true, normalizer_version: NORMALIZER_VERSION },
            session: { session_source: sessionSource, cwd_present: cwdPresent, duplicates_collapsed: 0 },
            privacy: { stripped_fields: stripped, preview_state: "absent", paths: "absent" },
            ...(unknowns.length > 0 ? { unknown_field_names: unknowns } : {}),
            raw_ref: { capture_id: h.capture_id, record_index: h.record_index },
          })
        );
        break;
      }
    }
  }

  // ---- pass 2: assemble tool.calls (explicit tool_use_id join)
  spans.sort((a, b) => {
    const ra = a.name === "claude_code.tool" ? 0 : 1;
    const rb = b.name === "claude_code.tool" ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return (a.span_id ?? "") < (b.span_id ?? "") ? -1 : 1;
  });
  for (const span of spans) {
    const id = toolCorrelationId(span); // shared: tool_use_id ?? gen_ai.tool.call.id
    if (id && toolGroups.has(id)) {
      const g = toolGroups.get(id)!;
      if (!g.span) {
        g.span = span;
        ledger.assign(recordIdentity(span), "mapped");
      } else {
        // additional matching span after the role is filled: deliberately folded into the same
        // tool.call — a mapped record, tracked distinctly for adapter health (not duplicates_collapsed).
        ledger.assign(recordIdentity(span), "mapped");
        ledger.foldedSourceDuplicates += 1;
      }
    } else {
      report.unsupported_events += 1; // preserved in caller's raw capture; counted, never guessed onto an activity
      ledger.assign(recordIdentity(span), "unsupported");
    }
  }

  const sortedGroups = [...toolGroups.values()].sort((a, b) =>
    a.tool_use_id < b.tool_use_id ? -1 : 1
  );
  for (const g of sortedGroups) {
    const res = assembleToolCall(PROVIDER, sessionId, g, limits.maxUnknownFields);
    activities.push(res.activity);
    report.conflicts += res.conflicts;
    report.redacted_values += res.redactedValues;
    report.stripped_field_total += res.strippedCount;
    if (res.activity.unknown_field_names) {
      report.unknown_fields_recorded += res.activity.unknown_field_names.length;
    }
    if (res.activity.provenance.otel && res.activity.provenance.hook) {
      report.joined_tool_calls += 1;
    }
    const orphan = res.activity.provenance.orphan_reason;
    if (orphan) report.orphans[orphan] = (report.orphans[orphan] ?? 0) + 1;
  }

  // ---- dedupe by intrinsic identity
  const { kept, collapsed } = dedupeByEventId(activities);
  report.duplicates_collapsed = collapsed;

  // ---- ordering: anchored by occurred_at; unanchored by type rank + event_id.
  const typeRank = (a: AgentActivityV1): number =>
    a.activity_type === "session.start" ? 0 : a.activity_type === "subagent.lifecycle" ? 2 : 3;
  const sessionSourceRank: Record<string, number> = { startup: 0, resume: 1, clear: 2, compact: 3, fork: 4, unknown: 5 };

  const anchored = kept.filter((a) => a.occurred_at !== null);
  const unanchoredStarts = kept.filter((a) => a.occurred_at === null && a.activity_type === "session.start");
  const unanchoredRest = kept.filter((a) => a.occurred_at === null && a.activity_type !== "session.start");

  anchored.sort((a, b) =>
    a.occurred_at! < b.occurred_at! ? -1 : a.occurred_at! > b.occurred_at! ? 1 : a.event_id < b.event_id ? -1 : 1
  );
  unanchoredStarts.sort((a, b) => {
    const ra = sessionSourceRank[a.session?.session_source ?? "unknown"] ?? 5;
    const rb = sessionSourceRank[b.session?.session_source ?? "unknown"] ?? 5;
    return ra - rb || (a.event_id < b.event_id ? -1 : 1);
  });
  unanchoredRest.sort((a, b) => {
    const ra = typeRank(a);
    const rb = typeRank(b);
    if (ra !== rb) return ra - rb;
    const aid = a.subagent?.agent_id ?? "";
    const bid = b.subagent?.agent_id ?? "";
    if (aid !== bid) return aid < bid ? -1 : 1;
    const pa = a.subagent?.phase === "start" ? 0 : 1;
    const pb = b.subagent?.phase === "start" ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.event_id < b.event_id ? -1 : 1;
  });

  // Presentation order (array position) is derived here from occurred_at + type
  // rank; it is the timeline order, not the source ordinal. `sequence` retains
  // each activity's own source ordinal (or null) and is never overwritten with
  // an array index — the cockpit orders by effective_time, not this position.
  const ordered = [...unanchoredStarts, ...anchored, ...unanchoredRest];

  // ---- Central untrusted-string policy on every emitted activity,
  // then the hard size budget with guaranteed fallback.
  for (let i = 0; i < ordered.length; i++) {
    report.redacted_values += sanitizeEmittedStrings(ordered[i]);
    ordered[i] = enforceBudget(ordered[i], limits.maxActivityBytes);
  }

  report.activities_out = ordered.length;

  // Record-fate accounting into the report (internal only; not the cloud contract).
  // The admitted denominator is set independently from the normalization unit (every admitted
  // record, incl. quarantine) — not the disposition sum — so `records_received === Σ dispositions`
  // is a real assertion that catches an unassigned record; the ledger also proves one-time
  // assignment per identity (assignedCount).
  report.dispositions = { ...ledger.counts };
  report.records_received = records.length;
  report.folded_source_duplicates = ledger.foldedSourceDuplicates;
  report.correlation_quality = { ...ledger.correlationQuality };

  // The enclosing envelope's session id is untrusted too — apply the same
  // central bounded/redacted policy so a secret-shaped session id cannot leak
  // through NormalizedSession.source (activities were already sanitized above).
  return {
    schema_version: "gman.activity.v1",
    source: { provider: PROVIDER, source_session_id: safeMetadataString(sessionId) },
    activities: ordered,
    report,
  };
}

function groupBySession(records: SourceRecord[]): {
  sessions: Map<string, SourceRecord[]>;
  sessionless: SourceRecord[];
} {
  const sessions = new Map<string, SourceRecord[]>();
  const sessionless: SourceRecord[] = [];
  for (const r of records) {
    const s = sessionOf(r);
    if (!s) {
      sessionless.push(r);
      continue;
    }
    const bucket = sessions.get(s);
    if (bucket) bucket.push(r);
    else sessions.set(s, [r]);
  }
  return { sessions, sessionless };
}

/**
 * The correlation unit key for one record. Records that must be normalized together to be
 * classified correctly share a key: an `api_request`+`assistant_response` pair by `session|request_id`
 * (`llm:…`), a tool-evidence/span group by `session|tool_use_id` (`tool:…`). Every other record — a
 * prompt, an mcp connection, a meta event, an unknown event, a sessionless quarantine — is its own
 * single-record unit (`single:…` by intrinsic identity). Grouping by this key never splits a
 * correlation pair, and a cap measured in units bounds work while auditing whole independent pairs.
 */
export function unitKeyOf(r: SourceRecord): string {
  const s = sessionOf(r) ?? "unattributed";
  const fam = classifyObservedEvent(r).family;
  if (fam === "llm_request" || fam === "llm_response") {
    const rid = r.kind === "otel-log" ? str(r.attrs["request_id"]) : undefined;
    if (rid) return `llm:${s}:${rid}`;
  } else if (fam === "tool_evidence") {
    const tid = toolCorrelationId(r); // shared: spans use tool_use_id ?? gen_ai.tool.call.id
    if (tid) return `tool:${s}:${tid}`;
  }
  return `single:${recordIdentity(r)}`;
}

/**
 * Partition records into whole correlation units for the bounded doctor audit, keyed by
 * `unitKeyOf`. A request/response pair or a tool group is one unit; everything else is a singleton.
 * Deterministic order: by unit key. Pure; a caller may admit whole units up to a unit cap and
 * normalize each independently (each unit is self-contained for correlation).
 */
export function partitionUnits(records: SourceRecord[]): SourceRecord[][] {
  const groups = new Map<string, SourceRecord[]>();
  for (const r of records) {
    const k = unitKeyOf(r);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  return [...groups.keys()].sort().map((k) => groups.get(k)!);
}

/** Normalize every session present. No majority vote, nothing discarded. */
export function normalizeAllSessions(records: SourceRecord[], opts: NormalizeOptions = {}): NormalizedBatch {
  const limits = resolveLimits(opts);
  const { sessions, sessionless } = groupBySession(records);

  const out: NormalizedSession[] = [];
  const ids = [...sessions.keys()].sort();

  if (ids.length === 0) {
    if (sessionless.length > 0) {
      out.push(normalizeOneSession(UNATTRIBUTED, sessionless, limits, 0));
    }
  } else if (ids.length === 1) {
    // Sole session: sessionless quarantines from the same captures attach here.
    out.push(normalizeOneSession(ids[0], [...sessions.get(ids[0])!, ...sessionless], limits, 0));
  } else {
    for (const id of ids) out.push(normalizeOneSession(id, sessions.get(id)!, limits, 0));
    if (sessionless.length > 0) {
      out.push(normalizeOneSession(UNATTRIBUTED, sessionless, limits, 0));
    }
  }
  return { schema_version: "gman.activity.v1", sessions: out };
}

/**
 * Single-session form. When input holds multiple sessions the caller must name
 * the target — anything else throws; no majority vote exists. Records
 * from other sessions are counted as foreign (explicitly excluded by the
 * caller's stated boundary), never silently chosen against.
 */
export function normalizeRecords(records: SourceRecord[], opts: NormalizeOptions = {}): NormalizedSession {
  const limits = resolveLimits(opts);
  const { sessions, sessionless } = groupBySession(records);
  const ids = [...sessions.keys()].sort();

  let target: string;
  if (opts.target_session_id) {
    target = opts.target_session_id;
  } else if (ids.length <= 1) {
    target = ids[0] ?? "unknown-session";
  } else {
    throw new TypeError(
      `Input contains ${ids.length} sessions (${ids.join(", ")}); pass target_session_id or use normalizeAllSessions()`
    );
  }

  const own = sessions.get(target) ?? [];
  const foreign = records.length - own.length - sessionless.length;
  return normalizeOneSession(target, [...own, ...sessionless], limits, Math.max(0, foreign));
}
