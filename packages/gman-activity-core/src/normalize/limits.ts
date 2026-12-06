// Hostile-input limits. The byte checks run before JSON.parse — oversized
// untrusted input is never parsed.

export interface Limits {
  /**
   * Max bytes for a single untrusted logical record (an NDJSON line, or one
   * extracted OTLP logRecord/span) — not the transport batch.
   */
  maxRecordBytes: number;
  /** Max bytes for a whole untrusted capture/transport batch — checked before JSON.parse. */
  maxCaptureBytes: number;
  /** Max JSON nesting depth after parse. */
  maxDepth: number;
  /** Max logical records extracted per capture; excess is quarantined and counted. */
  maxRecordCount: number;
  /** Max serialized bytes for one emitted canonical activity (transport-fit, configurable — not a semantic constant). */
  maxActivityBytes: number;
  /** Max entries in unknown_field_names. */
  maxUnknownFields: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxRecordBytes: 256 * 1024,
  maxCaptureBytes: 16 * 1024 * 1024,
  maxDepth: 32,
  maxRecordCount: 10_000,
  maxActivityBytes: 8 * 1024,
  maxUnknownFields: 32,
};

/**
 * Smallest maxActivityBytes the minimal fallback envelope is guaranteed to
 * fit. Configuring below this is a programmer error and throws.
 */
export const MIN_ACTIVITY_BYTES = 640;

export function byteLength(input: string | Uint8Array): number {
  return typeof input === "string" ? Buffer.byteLength(input, "utf8") : input.byteLength;
}

/** Iterative depth check — no recursion, bounded stack. */
export function exceedsDepth(value: unknown, maxDepth: number): boolean {
  const stack: Array<{ v: unknown; d: number }> = [{ v: value, d: 0 }];
  while (stack.length > 0) {
    const { v, d } = stack.pop()!;
    if (d > maxDepth) return true;
    if (v !== null && typeof v === "object") {
      const values = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
      for (const child of values) {
        if (child !== null && typeof child === "object") stack.push({ v: child, d: d + 1 });
      }
    }
  }
  return false;
}
