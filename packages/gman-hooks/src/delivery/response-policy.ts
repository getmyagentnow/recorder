// Delivery response classification by scope. Status + failure scope decide
// disposition — an HTML body never does.

import type { DeliveryDisposition } from "../types";

export interface ClassifiedResponse {
  disposition: DeliveryDisposition;
  reason: string;
  /** For retryable responses, ms to wait if the server told us (Retry-After). */
  retryAfterMs?: number;
}

export interface RawResponse {
  status: number;
  headers?: Record<string, string | undefined>;
  networkError?: boolean;
  timeout?: boolean;
  /** Set when the cloud gate refused the target (retryable — config problem). */
  gateBlocked?: string;
  /** The gateway's typed rejection code (JSON body `code`), when present. */
  code?: string;
}

function parseRetryAfter(headers?: Record<string, string | undefined>): number | undefined {
  if (!headers) return undefined;
  const ra = headers["retry-after"] ?? headers["Retry-After"];
  if (!ra) return undefined;
  const secs = Number(ra);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(ra);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

export function classifyResponse(r: RawResponse): ClassifiedResponse {
  // A gate-blocked target is a durable config problem, not a transient outage —
  // pause the worker (retain the queue) rather than retry forever.
  if (r.gateBlocked) return { disposition: "pause_worker", reason: "cloud_gate_blocked" };
  if (r.networkError) return { disposition: "retry", reason: "network_error" };
  if (r.timeout) return { disposition: "retry", reason: "timeout" };
  const s = r.status;
  if (s >= 200 && s < 300) return { disposition: "acknowledged", reason: `http_${s}` };
  if (s === 409) {
    // A typed coordinate incompatibility pauses the event channel
    // (scoped to its own coordinate — the health channel is unaffected).
    // Only the duplicate/idempotency 409 is an acknowledgement.
    if (r.code === "activity_contract_unsupported") return { disposition: "pause_worker", reason: "incompatible_activity_contract" };
    if (r.code === "envelope_unsupported") return { disposition: "pause_worker", reason: "incompatible_envelope" };
    return { disposition: "acknowledged", reason: "duplicate_409" }; // the gateway's idempotent replay answer
  }
  if (s === 400 || s === 413 || s === 422) return { disposition: "quarantine", reason: `http_${s}` };
  // Credential rejection — pause + retain; recovery requires a changed credentialId.
  if (s === 401) return { disposition: "pause_worker", reason: "credential_rejected_401" };
  if (s === 403) return { disposition: "pause_worker", reason: "credential_rejected_403" };
  if (s === 408 || s === 429 || s >= 500) {
    return { disposition: "retry", reason: `http_${s}`, retryAfterMs: parseRetryAfter(r.headers) };
  }
  if (s >= 300 && s < 400) {
    // Redirects: never auto-forward credentials to a new origin.
    return { disposition: "quarantine", reason: `redirect_${s}_not_followed` };
  }
  // Unknown 4xx: quarantine (client error) rather than hammer.
  return { disposition: "quarantine", reason: `http_${s}` };
}

/** Exponential backoff with full jitter. `rand` injected for determinism. */
export function backoffMs(attempt: number, rand: () => number, baseMs = 1000, maxMs = 60000): number {
  const cap = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 16));
  return Math.floor(rand() * cap);
}
