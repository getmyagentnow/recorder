// Capture-service orchestration logic. Reconstructs finality state
// deterministically from the journal, and the durable outbox is the single
// crash-safe emitted/queued transition — an event counts as emitted iff its
// full envelope is durably in the outbox. There is no separate emitted-id
// snapshot written ahead of the envelope.

import fs from "fs";
import path from "path";
import { readFrom, zeroCursor, type JournalCursor } from "../journal/reader";
import { FinalityEngine, type FinalityConfig, type FinalityMetrics } from "./finality";
import { DurableOutbox, type OutboxOptions } from "../delivery/outbox";
import { SessionMap } from "./session-map";
import type { DeliveryItem } from "../types";

export interface CompletenessCounters {
  corruptRecords: number;
  orphaned: number;
  /** Activities discarded because their session never produced a hook record (not an enrolled project). */
  unenrolledDropped?: number;
  // Note: lateRecords is deliberately not durable. It is a per-daemon-life observation the journal
  // cannot reconstruct on restart; persisting it would let a new daemon inherit a previous one's
  // count. The live value is published in the (fresh, token-scoped) heartbeat instead.
}

function persistJson(file: string, obj: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function loadJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export interface ScopeFilter {
  /**
   * Keep only sessions that also produced hook records. Used when telemetry is
   * enabled machine-wide (user settings) but hooks are installed per project:
   * OTel from sessions in other projects is held briefly, then discarded.
   */
  requireHookEvidence: boolean;
  /** How long an activity waits for its session's first hook record before it is discarded. */
  holdMs?: number;
}

export class CaptureService {
  readonly engine: FinalityEngine;
  readonly outbox: DurableOutbox;
  private cursor: JournalCursor = zeroCursor();
  private corrupt = 0;
  private held = new Map<string, { item: DeliveryItem; sinceMs: number; claudeSession: string }>();
  private unenrolledDropped = 0;

  constructor(
    private readonly journalBase: string,
    outboxDir: string,
    private readonly countersFile: string,
    cfg: FinalityConfig,
    private readonly sessionMap?: SessionMap,
    private readonly scope?: ScopeFilter,
    outboxOptions?: OutboxOptions
  ) {
    this.outbox = new DurableOutbox(outboxDir, outboxOptions);
    // Emitted set is reconstructed from the durable outbox — never a
    // separate snapshot that could outrun the envelope.
    this.engine = new FinalityEngine(cfg, this.outbox.emittedIds());
  }

  /** Reconstruct pending finality state by scanning the journal from 0. */
  rebuild(): { corruptRecords: number; records: number } {
    this.cursor = zeroCursor();
    const r = readFrom(this.journalBase, this.cursor);
    // Establish the retained-journal boundary from the lowest segment actually present
    // Before replaying any record. Semantic late-response classification during replay must know
    // that earlier history was truncated (→ uncheckable), not mistake absence for incomplete.
    // Empty/origin journal: no truncation is proven, so the boundary stays at origin (0).
    let minSeg = Infinity;
    for (const rec of r.records) if (rec.segment < minSeg) minSeg = rec.segment;
    this.engine.setRetainedSegmentBoundary(minSeg === Infinity ? 0 : minSeg);
    for (const rec of r.records) this.engine.addJournalRecord(rec);
    this.cursor = r.cursor;
    this.corrupt = r.corruptRecords;
    return { corruptRecords: r.corruptRecords, records: r.records.length };
  }

  /** Forward the GC-derived retained-journal boundary to the finality engine (orchestrator wiring). */
  setRetainedSegmentBoundary(segment: number): void {
    this.engine.setRetainedSegmentBoundary(segment);
  }

  /** Ingest any journal records appended since last poll (bounded tail read). */
  poll(): { newRecords: number; corruptRecords: number } {
    const r = readFrom(this.journalBase, this.cursor);
    for (const rec of r.records) this.engine.addJournalRecord(rec);
    this.cursor = r.cursor;
    this.corrupt += r.corruptRecords;
    return { newRecords: r.records.length, corruptRecords: r.corruptRecords };
  }

  markSessionClosed(claudeSession: string): void {
    this.engine.markSessionClosed(claudeSession);
  }

  /**
   * Advance settlement; for each newly finalized activity, map its session to a
   * stable GMAN v4 UUID and durably enqueue the full envelope before it counts
   * as emitted. Crash between finalize and enqueue therefore loses nothing: on
   * restart the bucket re-finalizes and (not being in the outbox) enqueues then.
   */
  settle(nowMs: number): DeliveryItem[] {
    const finalized = this.engine.tick(nowMs);
    const enqueued: DeliveryItem[] = [];
    const enqueue = (raw: DeliveryItem, claudeSession: string) => {
      const mapped = this.sessionMap ? this.sessionMap.resolve(claudeSession) : claudeSession;
      const item: DeliveryItem = { ...raw, session_id: mapped };
      if (this.outbox.enqueue(item, nowMs)) enqueued.push(item);
    };
    if (this.scope?.requireHookEvidence) {
      // Held items whose session has since produced a hook record go through now;
      // the rest are discarded once they have waited long enough. A discarded item
      // is not in the outbox, so a restart re-finalizes it and decides again.
      const holdMs = this.scope.holdMs ?? 60_000;
      for (const [id, h] of this.held) {
        if (this.engine.hasHookEvidence(h.claudeSession)) {
          this.held.delete(id);
          enqueue(h.item, h.claudeSession);
        } else if (nowMs - h.sinceMs >= holdMs) {
          this.held.delete(id);
          this.unenrolledDropped += 1;
        }
      }
    }
    for (const raw of finalized) {
      const claudeSession = raw.session_id;
      if (this.scope?.requireHookEvidence && !this.engine.hasHookEvidence(claudeSession)) {
        this.held.set(raw.event_id, { item: raw, sinceMs: nowMs, claudeSession });
        continue;
      }
      enqueue(raw, claudeSession);
    }
    this.persistCounters();
    return enqueued;
  }

  /** Activities currently waiting for their session's first hook record. */
  heldCount(): number {
    return this.held.size;
  }

  private persistCounters(): void {
    const m = this.engine.metrics();
    persistJson(this.countersFile, { corruptRecords: this.corrupt, orphaned: m.orphaned, ...(this.scope?.requireHookEvidence ? { unenrolledDropped: this.unenrolledDropped } : {}) } satisfies CompletenessCounters);
  }

  counters(): CompletenessCounters {
    return loadJson<CompletenessCounters>(this.countersFile, { corruptRecords: this.corrupt, orphaned: 0 });
  }

  metrics(): FinalityMetrics {
    return this.engine.metrics();
  }

  /** Segment index the capture cursor has consumed up to (for journal GC). */
  consumedSegment(): number {
    return this.cursor.segment;
  }

  /** Lowest journal segment any still-open bucket depends on. */
  minOpenSegment(): number {
    return this.engine.minOpenSegment();
  }
}
