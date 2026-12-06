// One shared logical-record budget with identical meaning on every input
// adapter (OTLP logs, OTLP traces, hook JSON arrays, hook NDJSON) — records
// And malformed-node quarantines both draw from it, so no path can bypass the
// count cap. Per-record byte limits use the same `maxRecordBytes` everywhere.

import type { Limits } from "./limits";
import type { QuarantineRecord } from "../schema/source-records";

export class RecordBudget {
  private used = 0;
  skipped = 0;
  constructor(private readonly max: number) {}

  /** Reserve one logical-record slot. Returns false (and counts skip) when exhausted. */
  take(): boolean {
    if (this.used >= this.max) {
      this.skipped += 1;
      return false;
    }
    this.used += 1;
    return true;
  }
}

/** Byte length of one logical record; NaN-safe. */
export function recordBytes(rec: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(rec), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY; // unserializable => treat as oversized
  }
}

export function overRecordBytes(rec: unknown, limits: Limits): boolean {
  return recordBytes(rec) > limits.maxRecordBytes;
}

/** Emit the single record_limit marker for a capture, if anything was skipped. */
export function recordLimitMarker(
  budget: RecordBudget,
  captureId: string,
  atIndex: number
): QuarantineRecord | null {
  if (budget.skipped <= 0) return null;
  return {
    kind: "quarantine",
    reason: "record_limit",
    byte_length: budget.skipped,
    capture_id: captureId,
    record_index: atIndex,
  };
}
