// Shared types. No I/O here.
import type { RiskFlag } from "@gman-ai/activity-core";

/** Source of a captured record. */
export type CaptureSourceKind = "hook" | "otlp-logs" | "otlp-traces";

/**
 * One framed journal record header — fixed-shape, requires no payload parsing
 * to write. The hook writes header+payload as a single framed append.
 */
export interface JournalHeader {
  v: 1;
  capture_id: string; // opaque, node-namespaced, collision-resistant
  kind: CaptureSourceKind;
  /** Original payload byte count before any truncation. */
  original_bytes: number;
  /** True if the stored payload is a bounded prefix of a larger input. */
  truncated: boolean;
  /** Wall-clock ms at append time, best-effort (ordering is not causal). */
  at_ms: number;
  /**
   * Set when one request was split across several frames. Readers pass the frames on only once all `parts` are
   * present, contiguously, so a batch is stored whole or not at all.
   */
  batch?: { id: string; part: number; parts: number };
}

export interface JournalRecord {
  header: JournalHeader;
  /** Raw captured bytes (bounded). Not sanitized — this is local-only raw. */
  payload: Buffer;
  /** Monotonic global record counter (delivery cursor / dedup key). */
  offset: number;
  /** Segment index this record lives in (journal GC reference accounting — L2). */
  segment: number;
}

/** Finality lifecycle for one correlated logical activity. */
export type FinalityStatus = "open" | "finalized";

export interface DeliveryItem {
  event_id: string;
  session_id: string; // mapped GMAN v4 UUID
  /** The finalized canonical activity (gman.activity.v1), serialized. */
  activity: unknown;
  /** Risk flags for a tool call. Beside the activity so only the local session file gets them. */
  flags?: RiskFlag[];
  /** Journal offsets that contributed — for reconstruction/audit. */
  source_offsets: number[];
  /** Highest journal segment that contributed (terminal-index retirement — L3). */
  max_segment?: number;
}

/** Response classification scope. */
export type DeliveryDisposition =
  | "acknowledged"
  | "quarantine"
  | "retry"
  | "pause_worker";
