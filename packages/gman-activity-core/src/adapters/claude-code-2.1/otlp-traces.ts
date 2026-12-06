// Version-pinned adapter: Claude Code 2.1.x beta OTLP/HTTP JSON *traces* bodies.
// Spans are used only for explicit-identifier enrichment; they never
// create activities on their own.
//
// Identical logical-record budget + per-record byte cap as the logs adapter.

import type { OtelSpanRecord, QuarantineRecord, SourceMeta } from "../../schema/source-records";
import type { Limits } from "../../normalize/limits";
import { overRecordBytes, recordBytes, RecordBudget, recordLimitMarker } from "../../normalize/budget";

interface AdapterOutput {
  records: OtelSpanRecord[];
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

export function parseOtlpTracesBody(
  body: unknown,
  meta: SourceMeta,
  limits: Limits,
  sharedBudget?: RecordBudget
): AdapterOutput {
  const records: OtelSpanRecord[] = [];
  const quarantined: QuarantineRecord[] = [];
  const budget = sharedBudget ?? new RecordBudget(limits.maxRecordCount);
  let index = 0;

  const q = (reason: QuarantineRecord["reason"], byteLength: number, idx: number) =>
    quarantined.push({ kind: "quarantine", reason, byte_length: byteLength, capture_id: meta.capture_id, record_index: idx });

  const resourceSpans = (body as any)?.resourceSpans;
  if (!Array.isArray(resourceSpans)) {
    if (budget.take()) q("invalid_shape", 0, index++);
    const m = recordLimitMarker(budget, meta.capture_id, index++);
    if (m) quarantined.push(m);
    return { records, quarantined };
  }

  for (const rs of resourceSpans) {
    if (rs === null || typeof rs !== "object") {
      if (budget.take()) q("invalid_shape", 0, index++);
      continue;
    }
    const scopeSpans = (rs as any).scopeSpans;
    if (!Array.isArray(scopeSpans)) {
      if (budget.take()) q("invalid_shape", 0, index++);
      continue;
    }
    for (const ss of scopeSpans) {
      if (ss === null || typeof ss !== "object") {
        if (budget.take()) q("invalid_shape", 0, index++);
        continue;
      }
      const spans = (ss as any).spans;
      if (!Array.isArray(spans)) {
        if (budget.take()) q("invalid_shape", 0, index++);
        continue;
      }
      for (const span of spans) {
        if (!budget.take()) {
          index++;
          continue;
        }
        const idx = index++;
        if (overRecordBytes(span, limits)) {
          q("oversized", recordBytes(span), idx);
          continue;
        }
        try {
          const attrs: Record<string, unknown> = {};
          if (Array.isArray((span as any)?.attributes)) {
            for (const a of (span as any).attributes) {
              if (a && typeof a === "object" && typeof a.key === "string") {
                attrs[a.key] = attrValue(a.value);
              }
            }
          }
          records.push({
            kind: "otel-span",
            name: typeof (span as any)?.name === "string" ? (span as any).name : "unknown",
            trace_id: typeof (span as any)?.traceId === "string" ? (span as any).traceId : undefined,
            span_id: typeof (span as any)?.spanId === "string" ? (span as any).spanId : undefined,
            parent_span_id:
              typeof (span as any)?.parentSpanId === "string" && (span as any).parentSpanId !== ""
                ? (span as any).parentSpanId
                : undefined,
            attrs,
            capture_id: meta.capture_id,
            record_index: idx,
          });
        } catch {
          q("invalid_shape", 0, idx);
        }
      }
    }
  }
  const m = recordLimitMarker(budget, meta.capture_id, index++);
  if (m) quarantined.push(m);
  return { records, quarantined };
}
