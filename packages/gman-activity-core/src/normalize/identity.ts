// Deterministic, order-independent event identity. Inputs are intrinsic keys or sanitized allowlisted
// primitives only — never normalized sequence, filenames, arrival order, or
// raw sensitive bytes.

import { createHash } from "crypto";

const SEP = "␟"; // symbol-for-unit-separator; cannot appear in our keys

export function digest(parts: Array<string | number | boolean | null | undefined>): string {
  const h = createHash("sha256");
  h.update(parts.map((p) => String(p ?? "")).join(SEP));
  return h.digest("hex").slice(0, 32);
}

export function toolCallId(provider: string, session: string, toolUseId: string): string {
  return digest([provider, session, "tool", toolUseId]);
}

export function llmRequestId(
  provider: string,
  session: string,
  requestId?: string,
  spanId?: string,
  fallbackFingerprint?: string
): string {
  if (requestId) return digest([provider, session, "llm", requestId]);
  if (spanId) return digest([provider, session, "llm-span", spanId]);
  return digest([provider, session, "llm-fp", fallbackFingerprint ?? ""]);
}

export function promptId(provider: string, session: string, promptIdAttr: string): string {
  return digest([provider, session, "prompt", promptIdAttr]);
}

export function subagentLifecycleId(
  provider: string,
  session: string,
  agentId: string,
  phase: "start" | "stop"
): string {
  return digest([provider, session, "subagent", agentId, phase]);
}

/** Fingerprints are computed over sanitized allowlisted primitives only. */
export function subagentSummaryId(
  provider: string,
  session: string,
  sanitized: Array<string | number | undefined>
): string {
  return digest([provider, session, "subagent_summary", ...sanitized]);
}

export function sessionStartId(
  provider: string,
  session: string,
  sessionSource: string,
  cwdPresent: boolean,
  permissionMode?: string
): string {
  // Sanitized-field fingerprint — no timestamps, no wall-clock buckets, no raw payload bytes.
  return digest([provider, session, "session_start", sessionSource, cwdPresent, permissionMode]);
}

/**
 * Quarantine / capture-gap identity: caller's
 * opaque capture_id + error class + local record index + byte length.
 * Never a hash of raw record content. Consequence, documented: identity for
 * malformed records is stable only per (capture_id, record_index) — if the
 * same malformed bytes arrive under a different capture_id or position, they
 * get a different event_id. That is the accepted, privacy-safe trade-off.
 */
export function quarantineId(
  provider: string,
  captureId: string,
  reason: string,
  recordIndex: number,
  byteLength: number
): string {
  return digest([provider, "gap", captureId, reason, recordIndex, byteLength]);
}
