// activity-core public API.
//
// Two documented boundaries:
//   ingestCapture()  — untrusted: transport-batch byte cap enforced before
//                      JSON.parse (maxCaptureBytes); logical records are then
//                      bounded/counted during extraction. Violations
//                      quarantine, never throw.
//   normalizeParsed() — trusted: caller already holds parsed objects and has
//                      accepted allocation risk; output bounds still apply.
//
// Data errors never throw. Programmer errors (wrong argument types, missing
// meta, a maxActivityBytes below the guaranteed-fit floor) throw normally.
//
// Multi-session input is first-class — normalizeAll() emits every session;
// normalize() requires an explicit target when input is multi-session.

import { parseOtlpLogsBody } from "./adapters/claude-code-2.1/otlp-logs";
import { parseOtlpTracesBody } from "./adapters/claude-code-2.1/otlp-traces";
import { parseHookObject, parseHookObjects } from "./adapters/claude-code-2.1/hook-records";
import { byteLength, DEFAULT_LIMITS, exceedsDepth, type Limits } from "./normalize/limits";
import { RecordBudget, recordLimitMarker } from "./normalize/budget";
import {
  normalizeAllSessions,
  normalizeRecords,
  partitionUnits,
  unitKeyOf,
  type NormalizeOptions,
} from "./normalize/pipeline";
import type { CaptureMeta, QuarantineRecord, SourceRecord } from "./schema/source-records";
import type { NormalizedBatch, NormalizedSession } from "./schema/activity";

export * from "./schema/activity";
export * from "./schema/source-records";
export type { ActivitySink, ActivityEnvelope, SinkResult, SinkOutcome, SinkHealth } from "./sink";
export { DEFAULT_LIMITS, MIN_ACTIVITY_BYTES } from "./normalize/limits";
export type { Limits } from "./normalize/limits";
export type { NormalizeOptions } from "./normalize/pipeline";
export { safeMetadataString, containsSecret } from "./normalize/privacy";
export { classifyCommand, COMMAND_CATEGORIES, type CommandCategory } from "./normalize/command-category";
export { exitCodeFromFailure, exitCodeFromSuccess } from "./normalize/exit-code";
export { hasPlainRepoNames, withoutPlainRepoNames } from "./repo-names";
export {
  classifyObservedEvent,
  isIntentionalZeroOutput,
  toolCorrelationId,
  recordIdentity,
  DispositionLedger,
  HOOK_META_EVENTS,
  CLIENT_OPERATIONAL_EVENTS,
  type EventFamily,
  type Disposition,
} from "./normalize/disposition";

function quarantine(
  meta: CaptureMeta,
  reason: QuarantineRecord["reason"],
  recordIndex: number,
  byteLen: number
): QuarantineRecord {
  return {
    kind: "quarantine",
    reason,
    byte_length: byteLen,
    capture_id: meta.capture_id,
    record_index: recordIndex,
  };
}

function requireMeta(meta: CaptureMeta): void {
  // Programmer-error boundary: invalid API usage throws.
  if (!meta || typeof meta.capture_id !== "string" || meta.capture_id.length === 0) {
    throw new TypeError("CaptureMeta.capture_id is required");
  }
  if (typeof meta.source_kind !== "string") {
    throw new TypeError("CaptureMeta.source_kind is required");
  }
}

/**
 * Untrusted ingestion boundary. The transport batch is bounded by
 * maxCaptureBytes before JSON.parse; logical records (NDJSON lines, extracted
 * OTLP logRecords/spans) are bounded by maxRecordBytes and counted against
 * maxRecordCount during extraction.
 */
export function ingestCapture(
  raw: string | Uint8Array,
  meta: CaptureMeta,
  limitsIn?: Partial<Limits>
): SourceRecord[] {
  requireMeta(meta);
  const limits: Limits = { ...DEFAULT_LIMITS, ...(limitsIn ?? {}) };
  const totalBytes = byteLength(raw);
  if (totalBytes > limits.maxCaptureBytes) {
    return [quarantine(meta, "oversized", 0, totalBytes)]; // never parsed
  }
  const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");

  if (meta.source_kind === "hook-ndjson") {
    const out: SourceRecord[] = [];
    const budget = new RecordBudget(limits.maxRecordCount); // One shared budget meaning
    const lines = text.split("\n");
    let idx = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      if (!budget.take()) continue; // count cap — every emitted item counts
      const i = idx++;
      const lineBytes = byteLength(trimmed);
      if (lineBytes > limits.maxRecordBytes) {
        out.push(quarantine(meta, "oversized", i, lineBytes)); // never parsed
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        out.push(quarantine(meta, "unparseable", i, lineBytes));
        continue;
      }
      if (exceedsDepth(parsed, limits.maxDepth)) {
        out.push(quarantine(meta, "too_deep", i, lineBytes));
        continue;
      }
      out.push(parseHookObject(parsed, meta, i));
    }
    const marker = recordLimitMarker(budget, meta.capture_id, idx);
    if (marker) out.push(marker);
    return out;
  }

  // Whole-body kinds: bounded by maxCaptureBytes above (the transport batch),
  // Not by maxRecordBytes — a valid multi-record OTLP batch may legitimately
  // exceed the per-record limit.
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [quarantine(meta, "unparseable", 0, totalBytes)];
  }
  if (exceedsDepth(body, limits.maxDepth)) {
    return [quarantine(meta, "too_deep", 0, totalBytes)];
  }
  return routeParsed(body, meta, limits);
}

function routeParsed(parsed: unknown, meta: CaptureMeta, limits: Limits): SourceRecord[] {
  switch (meta.source_kind) {
    case "otlp-logs": {
      const { records, quarantined } = parseOtlpLogsBody(parsed, meta, limits);
      return [...records, ...quarantined];
    }
    case "otlp-traces": {
      const { records, quarantined } = parseOtlpTracesBody(parsed, meta, limits);
      return [...records, ...quarantined];
    }
    case "otlp-metrics":
      // Metrics are not per-activity data.
      return [];
    case "hook-json":
    case "hook-ndjson": {
      const objs = Array.isArray(parsed) ? parsed : [parsed];
      const { records, quarantined } = parseHookObjects(objs, meta, limits);
      return [...records, ...quarantined];
    }
    default:
      throw new TypeError(`Unknown source_kind: ${String((meta as any).source_kind)}`);
  }
}

/**
 * Trusted boundary: caller supplies already-parsed JSON (and has accepted the
 * allocation risk of parsing it). Logical-record bounds still apply.
 */
export function normalizeParsed(parsed: unknown, meta: CaptureMeta, limitsIn?: Partial<Limits>): SourceRecord[] {
  requireMeta(meta);
  const limits: Limits = { ...DEFAULT_LIMITS, ...(limitsIn ?? {}) };
  return routeParsed(parsed, meta, limits);
}

/**
 * Single-session normalization. Multi-session input requires
 * opts.target_session_id (or use normalizeAll).
 */
export function normalize(records: SourceRecord[], opts?: NormalizeOptions): NormalizedSession {
  if (!Array.isArray(records)) throw new TypeError("normalize() expects SourceRecord[]");
  return normalizeRecords(records, opts ?? {});
}

/** Normalize every session in the input. Nothing is discarded. */
export function normalizeAll(records: SourceRecord[], opts?: NormalizeOptions): NormalizedBatch {
  if (!Array.isArray(records)) throw new TypeError("normalizeAll() expects SourceRecord[]");
  return normalizeAllSessions(records, opts ?? {});
}

/** Partition into whole correlation units (llm pair / tool group / singleton) for the audit cap. */
export { partitionUnits, unitKeyOf };

/** Convenience: ingest several captures and normalize them together (all sessions). */
export function normalizeCaptures(
  captures: Array<{ raw: string | Uint8Array; meta: CaptureMeta }>,
  opts?: NormalizeOptions
): NormalizedBatch {
  const records: SourceRecord[] = [];
  for (const c of captures) {
    records.push(...ingestCapture(c.raw, c.meta, opts?.limits));
  }
  return normalizeAll(records, opts);
}

// gman.summary.v1 — canonical session-summary contract

export * from "./summary/types";
export { parseSummaryProjectionV1, basenameOf, type ValidatedProjectionRow, type ParsedProjection } from "./summary/projection";
export { deriveSessionSummaryV1, ExtractionInconsistencyError, type ExtractionEnvelopeV1 } from "./summary/derive";
