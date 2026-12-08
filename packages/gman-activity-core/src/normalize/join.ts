// tool.call assembly — joins OTel and hook records exclusively by tool_use_id.
// No temporal matching exists in this module or anywhere else.
//
// Duplicate records for one role are collected, selected
// deterministically by non-sensitive source metadata (capture_id,
// record_index), and conflicting duplicates mark the activity `partial` with
// name-only conflict evidence. Output is byte-identical under input reversal.

import type { HookRecord, OtelLogRecord, OtelSpanRecord } from "../schema/source-records";
import type { AgentActivityV1, OrphanReason } from "../schema/activity";
import { NORMALIZER_VERSION } from "../schema/activity";
import { toolCallId } from "./identity";
import { mcpInfo, strippedFrom, toolTarget, unknownFieldNames, containsSecret } from "./privacy";
import { classifyShellCommand, type CommandCategory } from "./command-category";
import { exitCodeFromFailure, exitCodeFromSuccess, SHELL_TOOLS } from "./exit-code";

export interface ToolGroup {
  tool_use_id: string;
  hookPre: HookRecord[];
  hookPost: HookRecord[];
  hookPostFailure: HookRecord[];
  otelDecision: OtelLogRecord[];
  otelResult: OtelLogRecord[];
  span?: OtelSpanRecord;
}

export function emptyToolGroup(id: string): ToolGroup {
  return { tool_use_id: id, hookPre: [], hookPost: [], hookPostFailure: [], otelDecision: [], otelResult: [] };
}

export function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * A source ordinal (`event.sequence`) as an available number or null. A legitimate
 * `0` is preserved; anything not a safe non-negative integer is `null` — never
 * fabricated. OTLP int64 arrives as a decimal string; Number() rounds values beyond
 * 2^53, so `Number.isSafeInteger` (not `Number.isInteger`) is required — a rounded
 * ordinal like 9223372036854775807 must reject to null, never silently corrupt.
 */
export function sourceSequence(v: unknown): number | null {
  const n = num(v);
  if (n === undefined || !Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

/** Minimum valid contributing `event.sequence` across otel records, else null. */
export function minSourceSequence(recs: Array<{ attrs: Record<string, unknown> } | undefined>): number | null {
  let min: number | null = null;
  for (const r of recs) {
    if (!r) continue;
    const s = sourceSequence(r.attrs["event.sequence"]);
    if (s !== null && (min === null || s < min)) min = s;
  }
  return min;
}

// JS Date valid range is ±8.64e15 ms from epoch. An untrusted but finite
// timestamp outside that range makes toISOString() throw RangeError, which
// would violate the data-no-throw guarantee. Guard the epoch and return null.
const MAX_EPOCH_MS = 8.64e15;

function epochToIso(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_EPOCH_MS) return null;
  try {
    const d = new Date(ms);
    const iso = d.toISOString();
    return iso;
  } catch {
    return null; // belt and suspenders — data must never throw
  }
}

export function nanoToIso(nano: string | undefined): string | null {
  const n = num(nano);
  if (n === undefined || n <= 0) return null;
  return epochToIso(Math.floor(n / 1e6));
}

export function msToIso(ms: number | undefined): string | null {
  if (ms === undefined) return null;
  return epochToIso(ms);
}

/** Deterministic, non-sensitive selection key: capture identity + position. */
function sourceKey(r: { capture_id: string; record_index: number }): string {
  return `${r.capture_id}␟${String(r.record_index).padStart(12, "0")}`;
}

/**
 * Select one record from duplicates deterministically; report whether the
 * duplicates disagree on the derived values we actually emit. `derive` maps a
 * record to a comparison fingerprint of safe derived values only.
 */
function selectRecord<T extends { capture_id: string; record_index: number }>(
  candidates: T[],
  derive: (r: T) => string
): { chosen: T | undefined; conflicting: boolean } {
  if (candidates.length === 0) return { chosen: undefined, conflicting: false };
  const sorted = [...candidates].sort((a, b) => (sourceKey(a) < sourceKey(b) ? -1 : 1));
  const first = derive(sorted[0]);
  const conflicting = sorted.some((c) => derive(c) !== first);
  return { chosen: sorted[0], conflicting };
}

const OTEL_TOOL_CONSUMED = new Set([
  "event.name",
  "event.timestamp",
  "event.sequence",
  "session.id",
  "prompt.id",
  "tool_name",
  "tool_use_id",
  "decision",
  "source",
  "success",
  "duration_ms",
  "tool_input_size_bytes",
  "tool_result_size_bytes",
]);

const HOOK_TOOL_CONSUMED = new Set([
  "hook_event_name",
  "session_id",
  "tool_name",
  "tool_use_id",
  "tool_input",
  "tool_response",
  "duration_ms",
  "error",
  "is_interrupt",
  "permission_mode",
]);

/** A shell tool call's command classified; undefined for other tools or a missing command. */
function shellCommand(toolName: string, toolInput: unknown): ReturnType<typeof classifyShellCommand> | undefined {
  if (!SHELL_TOOLS.has(toolName) || toolInput === null || typeof toolInput !== "object") return undefined;
  const cmd = (toolInput as Record<string, unknown>).command;
  return typeof cmd === "string" && cmd.trim().length > 0 ? classifyShellCommand(cmd) : undefined;
}

/** True when duplicate records of one role would report different exit codes. */
function exitCodesDisagree(recs: HookRecord[], read: (p: Record<string, unknown>) => number | undefined): boolean {
  return new Set(recs.map((r) => String(read(r.payload) ?? ""))).size > 1;
}

export interface ToolCallResult {
  activity: AgentActivityV1;
  redactedValues: number;
  conflicts: number;
  strippedCount: number;
}

export function assembleToolCall(
  provider: string,
  session: string,
  g: ToolGroup,
  maxUnknownFields: number
): ToolCallResult {
  const conflictFields: string[] = [];
  let redactedValues = 0;

  // Helper: byte length of a tool_input object, matching the emitted input_bytes.
  const inputBytesOf = (ti: unknown): string => {
    if (ti === undefined) return "";
    try {
      return String(Buffer.byteLength(JSON.stringify(ti), "utf8"));
    } catch {
      return "";
    }
  };

  // Each duplicate-role fingerprint must cover every canonical field
  // derived from that role, so any disagreement that could change output is
  // flagged. Values stay out of conflict output; only field names appear.
  const preSel = selectRecord(g.hookPre, (r) => {
    const cwd = r.payload["cwd"];
    const name = str(r.payload.tool_name) ?? "";
    const t = toolTarget(name, r.payload.tool_input, cwd);
    return [name, t.target ?? "", inputBytesOf(r.payload.tool_input), shellCommand(name, r.payload.tool_input)?.category ?? ""].join("␟");
  });
  if (preSel.conflicting) conflictFields.push("tool_input");
  const postSel = selectRecord(g.hookPost, (r) =>
    [String(num(r.payload.duration_ms) ?? ""), str(r.payload.tool_name) ?? ""].join("␟")
  );
  if (postSel.conflicting) conflictFields.push("hook_duration_ms");
  const failSel = selectRecord(g.hookPostFailure, (r) =>
    [String(r.payload.is_interrupt === true), String(num(r.payload.duration_ms) ?? "")].join("␟")
  );
  if (failSel.conflicting) conflictFields.push("is_interrupt");
  if (exitCodesDisagree(g.hookPost, exitCodeFromSuccess) || exitCodesDisagree(g.hookPostFailure, exitCodeFromFailure)) {
    conflictFields.push("exit_code");
  }
  const decSel = selectRecord(g.otelDecision, (r) =>
    [str(r.attrs["decision"]) ?? "", str(r.attrs["source"]) ?? ""].join("␟")
  );
  if (decSel.conflicting) conflictFields.push("decision");
  const resSel = selectRecord(g.otelResult, (r) =>
    [
      str(r.attrs["success"]) ?? "",
      String(num(r.attrs["duration_ms"]) ?? ""),
      String(num(r.attrs["tool_input_size_bytes"]) ?? ""),
      String(num(r.attrs["tool_result_size_bytes"]) ?? ""),
      str(r.attrs["tool_name"]) ?? "",
      str(r.attrs["prompt.id"]) ?? "",
    ].join("␟")
  );
  if (resSel.conflicting) conflictFields.push("tool_result");

  const hookPre = preSel.chosen;
  const hookPost = postSel.chosen;
  const hookPostFailure = failSel.chosen;
  const otelDecision = decSel.chosen;
  const otelResult = resSel.chosen;

  const hookAny = hookPre ?? hookPost ?? hookPostFailure;
  const otelAny = otelResult ?? otelDecision;

  const toolName =
    str(hookPre?.payload.tool_name) ??
    str(otelAny?.attrs["tool_name"]) ??
    str(hookPost?.payload.tool_name) ??
    "unknown";

  // Execution status. OTel authoritative; hooks fill gaps.
  const decisionStr = str(otelDecision?.attrs["decision"]);
  const successStr = str(otelResult?.attrs["success"]);
  let execution: AgentActivityV1["execution_status"];
  let orphan: OrphanReason | undefined;

  if (decisionStr === "reject") {
    execution = "denied";
  } else if (successStr === "true") {
    execution = "success";
  } else if (successStr === "false") {
    execution = "failure";
  } else if (hookPostFailure) {
    execution = "failure";
  } else if (hookPost) {
    execution = "success";
  } else if (hookPre) {
    execution = "unknown";
    orphan = otelDecision ? "no_post_event" : "no_decision";
  } else {
    execution = "unknown";
  }

  if (!hookAny && otelAny) orphan = orphan ?? "otel_only";
  if (hookAny && !otelAny) orphan = orphan ?? "hook_only";

  // Cross-checks: OTel authoritative; disagreement -> partial + field name only.
  const otelDuration = num(otelResult?.attrs["duration_ms"]);
  const hookDuration = num(hookPost?.payload.duration_ms ?? hookPostFailure?.payload.duration_ms);
  if (otelDuration !== undefined && hookDuration !== undefined && otelDuration !== hookDuration) {
    conflictFields.push("duration_ms");
  }
  if (successStr === "false" && hookPost !== undefined) conflictFields.push("execution_status");

  // Privacy: target from hook pre input (allowlist), sizes from OTel.
  const cwd = hookAny?.payload["cwd"];
  const pathRes = toolTarget(toolName, hookPre?.payload.tool_input, cwd);
  if (pathRes.redacted) redactedValues += 1;

  let inputBytes = num(otelResult?.attrs["tool_input_size_bytes"]);
  if (inputBytes === undefined && hookPre?.payload.tool_input !== undefined) {
    try {
      inputBytes = Buffer.byteLength(JSON.stringify(hookPre.payload.tool_input), "utf8");
    } catch {
      /* unmeasurable input is left undefined */
    }
  }

  // Stripped + unknown field names (names/types only).
  const strippedSet = new Set<string>();
  for (const rec of [hookPre, hookPost, hookPostFailure]) {
    if (rec) for (const f of strippedFrom(rec.payload)) strippedSet.add(f);
  }
  for (const rec of [otelDecision, otelResult]) {
    if (rec) for (const f of strippedFrom(rec.attrs)) strippedSet.add(f);
  }

  let unknowns = otelAny ? unknownFieldNames(otelAny.attrs, OTEL_TOOL_CONSUMED, maxUnknownFields) : [];
  if (hookPre) {
    const hookUnknowns = unknownFieldNames(hookPre.payload, HOOK_TOOL_CONSUMED, maxUnknownFields);
    const seen = new Set(unknowns.map((u) => u.name));
    for (const u of hookUnknowns) {
      if (!seen.has(u.name) && unknowns.length < maxUnknownFields) unknowns.push(u);
    }
  }

  const mcp = mcpInfo(toolName);
  const safeName = containsSecret(toolName) ? "[REDACTED]" : toolName;
  if (safeName !== toolName) redactedValues += 1;

  const occurred = nanoToIso(otelResult?.time_unix_nano) ?? nanoToIso(otelDecision?.time_unix_nano);
  const observed = msToIso(hookPre?.received_at_ms ?? hookAny?.received_at_ms);

  const errorKind = hookPostFailure
    ? hookPostFailure.payload.is_interrupt === true
      ? ("interrupt" as const)
      : ("tool_error" as const)
    : undefined;

  // Shell tools: category from the command text (pre hook first; the post hooks repeat
  // tool_input), exit code from the hook that reported the outcome. The exit code is kept
  // only when it is the status of the command the category describes, and when it agrees
  // with the status telemetry reported. Only the integer and the enum are emitted.
  let exitCode: number | undefined;
  let category: CommandCategory | undefined;
  if (SHELL_TOOLS.has(toolName)) {
    const shell = shellCommand(toolName, (hookPre ?? hookPost ?? hookPostFailure)?.payload.tool_input);
    category = shell?.category;
    if (hookPostFailure && !hookPost) exitCode = exitCodeFromFailure(hookPostFailure.payload);
    else if (hookPost && !hookPostFailure) exitCode = exitCodeFromSuccess(hookPost.payload);
    if (!shell?.exitDescribes) exitCode = undefined;
    if (execution !== "success" && execution !== "failure") exitCode = undefined;
    if (execution === "failure" && exitCode === 0) exitCode = undefined;
  }

  const dedupedConflicts = [...new Set(conflictFields)].sort();

  const activity: AgentActivityV1 = {
    schema_version: "gman.activity.v1",
    event_id: toolCallId(provider, session, g.tool_use_id),
    activity_type: "tool.call",
    source: {
      provider,
      source_session_id: session,
      source_schema: "claude-code/observed-2.1.167",
    },
    occurred_at: occurred,
    observed_at: observed,
    // Source ordinal evidence: minimum valid contributing event.sequence across
    // the joined otel records; null when no otel record carried one (hook-only).
    sequence: minSourceSequence([...g.otelDecision, ...g.otelResult]),
    execution_status: execution,
    normalization_status: dedupedConflicts.length > 0 ? "partial" : "parsed",
    correlation: {
      tool_use_id: g.tool_use_id,
      ...(str(otelAny?.attrs["prompt.id"]) ? { prompt_id: str(otelAny?.attrs["prompt.id"]) } : {}),
      ...(g.span?.trace_id ? { trace_id: g.span.trace_id } : {}),
      ...(g.span?.span_id ? { span_id: g.span.span_id } : {}),
      ...(g.span?.parent_span_id ? { parent_span_id: g.span.parent_span_id } : {}),
    },
    provenance: {
      otel: Boolean(otelAny),
      hook: Boolean(hookAny),
      normalizer_version: NORMALIZER_VERSION,
      ...(orphan ? { orphan_reason: orphan } : {}),
      ...(dedupedConflicts.length > 0 ? { conflict_fields: dedupedConflicts } : {}),
    },
    content_scope: "metadata_only",
    tool: {
      name: safeName,
      is_mcp: mcp.is_mcp,
      ...(mcp.mcp_server ? { mcp_server: mcp.mcp_server } : {}),
      ...(pathRes.target ? { target: pathRes.target } : {}),
      ...(inputBytes !== undefined ? { input_bytes: inputBytes } : {}),
      ...(num(otelResult?.attrs["tool_result_size_bytes"]) !== undefined
        ? { output_bytes: num(otelResult?.attrs["tool_result_size_bytes"]) }
        : {}),
      ...(otelDuration !== undefined
        ? { duration_ms: otelDuration }
        : hookDuration !== undefined
          ? { duration_ms: hookDuration }
          : {}),
      ...(decisionStr && (decisionStr === "accept" || decisionStr === "reject")
        ? {
            decision: {
              decision: decisionStr,
              source: str(otelDecision?.attrs["source"]) ?? "unknown",
            },
          }
        : {}),
      ...(errorKind ? { error_kind: errorKind } : {}),
      ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
      ...(category !== undefined ? { command_category: category } : {}),
    },
    privacy: {
      stripped_fields: [...strippedSet].sort(),
      preview_state: pathRes.redacted ? "redacted" : pathRes.target ? "allowlisted" : "absent",
      paths: pathRes.paths,
    },
    ...(unknowns.length > 0 ? { unknown_field_names: unknowns } : {}),
    ...(hookPre
      ? { raw_ref: { capture_id: hookPre.capture_id, record_index: hookPre.record_index } }
      : otelAny
        ? { raw_ref: { capture_id: otelAny.capture_id, record_index: otelAny.record_index } }
        : {}),
  };

  return {
    activity,
    redactedValues,
    conflicts: dedupedConflicts.length,
    strippedCount: strippedSet.size,
  };
}
