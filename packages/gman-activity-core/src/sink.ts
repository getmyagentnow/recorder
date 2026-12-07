// Delivery sink seam. Everything up to the outbox is destination-independent;
// a sink is the only part that knows where finalized gman.activity.v1 records
// go (GMAN cloud ingest, a local file, later a user's own database).
//
// Delivery is at-least-once: a sink must treat event_id as an idempotency key,
// so a replayed record is acknowledged without being stored twice. A sink
// reports exactly one result per record it was handed; the outbox only marks a
// record delivered on "ack" or "duplicate", i.e. after a durable write.

import type { AgentActivityV1 } from "./schema/activity";

/** What the outbox hands a sink: one finalized activity plus its mapped GMAN session id. */
export interface ActivityEnvelope {
  event_id: string;
  /** Mapped GMAN session UUID (not the provider's session id). */
  session_id: string;
  activity: AgentActivityV1 | unknown;
}

export type SinkOutcome =
  /** Durably written. */
  | "ack"
  /** Already present (idempotent replay); counts as delivered. */
  | "duplicate"
  /** Transient failure; try again later. */
  | "retry"
  /** This record can never be accepted (malformed for this sink); set it aside. */
  | "reject"
  /** The sink itself is unusable (credentials, incompatible contract); stop and keep the queue. */
  | "pause";

export interface SinkResult {
  event_id: string;
  outcome: SinkOutcome;
  /** Typed reason, never raw exception text or secret material. */
  reason: string;
  /** For "retry": how long the destination asked us to wait, when it said. */
  retryAfterMs?: number;
}

export interface SinkHealth {
  ok: boolean;
  /** Typed, secret-free detail for status/doctor output. */
  detail: string;
}

export interface ActivitySink {
  /** Stable identifier; also the key for per-sink delivery progress. */
  readonly id: string;
  /** Most records the sink takes in one deliver() call. Default 1. */
  readonly maxBatch?: number;
  /**
   * True only for a sink that writes to the recording machine itself. Every other
   * sink receives records without plain repository and branch names unless the
   * user opts in (see withoutPlainRepoNames).
   */
  readonly local?: boolean;
  deliver(batch: readonly ActivityEnvelope[]): Promise<SinkResult[]>;
  health(): Promise<SinkHealth>;
}
