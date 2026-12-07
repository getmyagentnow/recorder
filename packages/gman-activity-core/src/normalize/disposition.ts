// Record dispositions: what became of each source record.
//
// A pure, versioned observed-event classifier: from a source record it returns the
//   provider event family and a zero-output policy. It carries no correlation or validation
//   state and never returns a final disposition (it cannot decide `auxiliary_joined`,
//   `mapped`, `unsupported`, or `malformed`, which depend on validation/correlation).
//
// The deterministic disposition assignment lives in the normalizer (pipeline.ts); this
//   module provides the closed disposition type and a one-time, record-identity-keyed ledger so
//   `mapped` is assigned per record (never a residual) and no record is assigned twice.

import type { SourceRecord } from "../schema/source-records";

/** Provider event family. Names, not dispositions. */
export type EventFamily =
  | "llm_request"
  | "llm_response"
  | "prompt"
  | "tool_evidence"
  | "subagent"
  | "session"
  | "mcp_connection"
  | "client_operational"
  | "hook_meta"
  | "quarantine"
  | "unknown";

export type ZeroOutputPolicy = "intentional" | "none";

/** Otel-log event names that are known instrumentation meta (intentionally zero-output). */
export const HOOK_META_EVENTS = new Set(["hook_registered", "hook_execution_start", "hook_execution_complete"]);

/**
 * Otel-log events about the Claude Code client itself (plugins, managed settings, local
 * retention, surveys), not about what the agent did. Routed like mcp_server_connection:
 * disposition `operational`, no activity, still counted. Behavioral events we don't map yet
 * (api_error, compaction, permission_mode_changed, ...) are deliberately absent so they keep
 * surfacing as gaps.
 */
export const CLIENT_OPERATIONAL_EVENTS = new Set([
  "plugin_loaded",
  "plugin_installed",
  "managed_settings_resolved",
  "retention_sweep",
  "feedback_survey",
  "hook_plugin_metrics",
]);

const OTEL_LOG_FAMILY: Record<string, EventFamily> = {
  api_request: "llm_request",
  assistant_response: "llm_response",
  user_prompt: "prompt",
  tool_decision: "tool_evidence",
  tool_result: "tool_evidence",
  subagent_completed: "subagent",
  mcp_server_connection: "mcp_connection",
};

/**
 * Classify a source record into a provider event family + zero-output policy, from the
 * event name/kind only. Pure and versioned to the pinned adapter vocabulary.
 */
export function classifyObservedEvent(rec: SourceRecord): { family: EventFamily; zeroOutputPolicy: ZeroOutputPolicy } {
  if (rec.kind === "quarantine") return { family: "quarantine", zeroOutputPolicy: "none" };
  if (rec.kind === "otel-span") return { family: "tool_evidence", zeroOutputPolicy: "none" };
  if (rec.kind === "otel-log") {
    const name = String((rec as any).event_name ?? "");
    if (HOOK_META_EVENTS.has(name)) return { family: "hook_meta", zeroOutputPolicy: "intentional" };
    if (CLIENT_OPERATIONAL_EVENTS.has(name)) return { family: "client_operational", zeroOutputPolicy: "intentional" };
    const fam = OTEL_LOG_FAMILY[name];
    if (fam === "mcp_connection") return { family: fam, zeroOutputPolicy: "intentional" };
    return { family: fam ?? "unknown", zeroOutputPolicy: "none" };
  }
  // hook records
  const ev = String((rec as any).event_name ?? "");
  if (ev === "SubagentStart" || ev === "SubagentStop") return { family: "subagent", zeroOutputPolicy: "none" };
  if (ev === "SessionStart") return { family: "session", zeroOutputPolicy: "none" };
  if (ev === "PreToolUse" || ev === "PostToolUse" || ev === "PostToolUseFailure") return { family: "tool_evidence", zeroOutputPolicy: "none" };
  return { family: "unknown", zeroOutputPolicy: "none" };
}

/** Family recognition used by the finality engine to spot intentionally-zero-output records by name. */
export function isIntentionalZeroOutput(family: EventFamily): boolean {
  return family === "hook_meta" || family === "mcp_connection" || family === "client_operational";
}

/**
 * The explicit tool-correlation id for a record — the join key that groups tool evidence into one
 * `tool.call`. An OTLP span carries it as `tool_use_id` or the `gen_ai.tool.call.id` fallback; hooks
 * and otel-logs use `tool_use_id`. This is the single source of truth shared by the normalizer's
 * tool join, the doctor-audit partitioner (`unitKeyOf`), and the finality engine, so a span with only
 * the fallback field never drifts into a different unit across those three layers. Returns undefined
 * when the record carries no tool-correlation id.
 */
export function toolCorrelationId(rec: SourceRecord): string | undefined {
  const s = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
  if (rec.kind === "otel-span") return s(rec.attrs["tool_use_id"]) ?? s(rec.attrs["gen_ai.tool.call.id"]);
  if (rec.kind === "otel-log") return s(rec.attrs["tool_use_id"]);
  if (rec.kind === "hook") return s(rec.payload["tool_use_id"]);
  return undefined;
}

/** Closed set of final semantic dispositions. */
export type Disposition = "mapped" | "auxiliary_joined" | "operational" | "meta_ignored" | "unsupported" | "malformed";

/** Intrinsic, restart-stable record identity (survives journal GC / offset re-derivation). */
export function recordIdentity(rec: SourceRecord): string {
  const anyRec = rec as any;
  return `${rec.kind}:${anyRec.capture_id}:${anyRec.record_index}`;
}

/**
 * One-time, record-identity-keyed disposition ledger. `mapped` is assigned, never computed as a
 * residual; a second assignment for the same identity is a defect (throws — surfaced by tests).
 */
export class DispositionLedger {
  private readonly assigned = new Set<string>();
  readonly counts: Record<Disposition, number> = {
    mapped: 0,
    auxiliary_joined: 0,
    operational: 0,
    meta_ignored: 0,
    unsupported: 0,
    malformed: 0,
  };
  /** duplicate source records deliberately folded into an existing activity (adapter-health only). */
  foldedSourceDuplicates = 0;
  /** mutually-exclusive correlation-quality facts about `unsupported` llm_response records. */
  readonly correlationQuality = { incomplete: 0, ambiguous: 0, uncheckable: 0 };

  assign(identity: string, disposition: Disposition): void {
    if (this.assigned.has(identity)) {
      throw new Error(`disposition assigned twice for record identity ${identity} (new=${disposition})`);
    }
    this.assigned.add(identity);
    this.counts[disposition] += 1;
  }

  /** distinct record identities that received exactly one disposition. */
  get assignedCount(): number {
    return this.assigned.size;
  }

  /** sum of the six disposition counters (a redundant cross-check; the admitted denominator is
   *  set independently from the normalization unit, so conservation is a real assertion). */
  get dispositionSum(): number {
    return (
      this.counts.mapped +
      this.counts.auxiliary_joined +
      this.counts.operational +
      this.counts.meta_ignored +
      this.counts.unsupported +
      this.counts.malformed
    );
  }
}
