// Version-pinned adapter: Claude Code 2.1.x OTLP/HTTP JSON *logs* bodies.
// This parses the shapes observed in the captured fixtures — it is not a
// universal OTLP implementation.
//
// The transport batch is bounded by maxCaptureBytes
// (before parse, in index.ts). Here, logical records and malformed nodes draw
// from one shared RecordBudget, and each logical record is byte-bounded by
// maxRecordBytes — identical meaning across every adapter.

import type { OtelLogRecord, QuarantineRecord, SourceMeta } from "../../schema/source-records";
import type { Limits } from "../../normalize/limits";
import { overRecordBytes, recordBytes, RecordBudget, recordLimitMarker } from "../../normalize/budget";

interface AdapterOutput {
  records: OtelLogRecord[];
  quarantined: QuarantineRecord[];
}

function attrValue(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if ("stringValue" in o) return o.stringValue;
  if ("intValue" in o) return typeof o.intValue === "string" ? Number(o.intValue) : o.intValue;
  if ("doubleValue" in o) return o.doubleValue;
  if ("boolValue" in o) return o.boolValue;
  return v;
}

function extractAttrs(list: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(list)) return out;
  for (const a of list) {
    if (a && typeof a === "object" && typeof (a as any).key === "string") {
      out[(a as any).key] = attrValue((a as any).value);
    }
  }
  return out;
}

export function parseOtlpLogsBody(
  body: unknown,
  meta: SourceMeta,
  limits: Limits,
  sharedBudget?: RecordBudget
): AdapterOutput {
  const records: OtelLogRecord[] = [];
  const quarantined: QuarantineRecord[] = [];
  const budget = sharedBudget ?? new RecordBudget(limits.maxRecordCount);
  let index = 0;

  // Each logical node (real record or malformed node) reserves one budget slot
  //. Past the cap, take() only counts — no extraction, O(1) per node —
  // and the input is already byte-bounded by maxCaptureBytes, so the scan is
  // bounded. `q`/`rec` helpers append only when a slot was reserved.
  const q = (reason: QuarantineRecord["reason"], byteLength: number, idx: number) =>
    quarantined.push({ kind: "quarantine", reason, byte_length: byteLength, capture_id: meta.capture_id, record_index: idx });

  const resourceLogs = (body as any)?.resourceLogs;
  if (!Array.isArray(resourceLogs)) {
    if (budget.take()) q("invalid_shape", 0, index++);
    const marker = recordLimitMarker(budget, meta.capture_id, index++);
    if (marker) quarantined.push(marker);
    return { records, quarantined };
  }

  for (const rl of resourceLogs) {
    if (rl === null || typeof rl !== "object") {
      if (budget.take()) q("invalid_shape", 0, index++);
      continue;
    }
    const scopeLogs = (rl as any).scopeLogs;
    if (!Array.isArray(scopeLogs)) {
      if (budget.take()) q("invalid_shape", 0, index++);
      continue;
    }
    for (const sl of scopeLogs) {
      if (sl === null || typeof sl !== "object") {
        if (budget.take()) q("invalid_shape", 0, index++);
        continue;
      }
      const logRecords = (sl as any).logRecords;
      if (!Array.isArray(logRecords)) {
        if (budget.take()) q("invalid_shape", 0, index++);
        continue;
      }
      for (const rec of logRecords) {
        if (!budget.take()) {
          index++;
          continue;
        }
        const idx = index++;
        if (overRecordBytes(rec, limits)) {
          q("oversized", recordBytes(rec), idx);
          continue;
        }
        try {
          const attrs = extractAttrs((rec as any)?.attributes);
          const eventName =
            typeof attrs["event.name"] === "string"
              ? (attrs["event.name"] as string)
              : typeof (rec as any)?.body?.stringValue === "string"
                ? ((rec as any).body.stringValue as string)
                : "unknown";
          records.push({
            kind: "otel-log",
            event_name: eventName,
            attrs,
            time_unix_nano:
              typeof (rec as any)?.timeUnixNano === "string" ? (rec as any).timeUnixNano : undefined,
            capture_id: meta.capture_id,
            record_index: idx,
            observed_at_ms: meta.observed_at_ms,
          });
        } catch {
          q("invalid_shape", 0, idx);
        }
      }
    }
  }
  const marker = recordLimitMarker(budget, meta.capture_id, index++);
  if (marker) quarantined.push(marker);
  return { records, quarantined };
}
