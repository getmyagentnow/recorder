// Internal source-record union: the adapter output / normalizer input shape.
// A SourceRecord is already parsed JSON but still unsanitized — privacy rules
// apply at normalization time, never assume a SourceRecord is cloud-safe.

export interface SourceMeta {
  /** Caller-supplied opaque capture identity. Never a filename. */
  capture_id: string;
  /** Capture-arrival wall clock (ms) when the caller knows it, e.g. receiver recv time. */
  observed_at_ms?: number;
}

export interface OtelLogRecord {
  kind: "otel-log";
  event_name: string;
  attrs: Record<string, unknown>;
  time_unix_nano?: string;
  capture_id: string;
  record_index: number;
  observed_at_ms?: number;
}

export interface OtelSpanRecord {
  kind: "otel-span";
  name: string;
  trace_id?: string;
  span_id?: string;
  parent_span_id?: string;
  attrs: Record<string, unknown>;
  capture_id: string;
  record_index: number;
}

export interface HookRecord {
  kind: "hook";
  event_name: string;
  payload: Record<string, unknown>;
  received_at_ms?: number;
  capture_id: string;
  record_index: number;
}

export interface QuarantineRecord {
  kind: "quarantine";
  reason: "oversized" | "too_deep" | "unparseable" | "invalid_shape" | "record_limit";
  /** Bytes of the rejected record; for reason "record_limit" this carries the count of records skipped past the cap. */
  byte_length: number;
  capture_id: string;
  record_index: number;
}

export type SourceRecord = OtelLogRecord | OtelSpanRecord | HookRecord | QuarantineRecord;

export type CaptureSourceKind =
  | "otlp-logs"
  | "otlp-traces"
  | "otlp-metrics"
  | "hook-ndjson"
  | "hook-json";

export interface CaptureMeta extends SourceMeta {
  source_kind: CaptureSourceKind;
}
