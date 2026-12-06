// Durable delivery outbox. The single crash-safe transition for a
// finalized activity + a permanent terminal-ID index so compaction can reclaim
// space without ever letting a delivered event replay.
//
// Files (all in `dir`, 0700):
//   outbox.log    — append-only: enqueue | ack | quarantine | retry | evict
//   terminal.idx  — append-only set of every event_id that ever became terminal
//                   (acked/quarantined/evicted). Survives compaction. This is
//                   the permanent emitted seed.
//
// emittedIds() = terminal.idx ∪ (enqueue ids still in outbox.log). Compaction
// drops terminal entries from outbox.log only after they are durably in
// terminal.idx, and fsyncs the temp file + parent directory.
//
// Several sinks: when constructed with `sinks`, every record keeps progress per
// sink. The enqueue line names the sinks the record is for (the ones configured
// when it was finalized, so a sink added later never receives older records);
// ack/quarantine/retry/evict lines name their sink. A record becomes terminal,
// and enters terminal.idx, only when every one of its sinks that is still
// configured is terminal for it. Lines without a sink field were written by a
// single-sink outbox and belong to `legacySink`. Without `sinks`, nothing is
// labelled and the file format is exactly the single-sink one.

import fs from "fs";
import path from "path";
import type { DeliveryItem } from "../types";
import { crc32 } from "../journal/framing";

type Line =
  | { t: "enqueue"; id: string; item: DeliveryItem; ms: number; sinks?: string[] }
  | { t: "ack"; id: string; ms: number; sink?: string }
  | { t: "quarantine"; id: string; reason: string; ms: number; sink?: string }
  | { t: "retry"; id: string; attempts: number; nextMs: number; sink?: string }
  | { t: "evict"; id: string; reason: string; ms: number; sink?: string };

export type OutboxStatus = "pending" | "acked" | "quarantined" | "evicted";

/** One record's progress toward one sink. */
interface SinkSlot {
  status: OutboxStatus;
  attempts: number;
  nextAttemptMs: number;
  reason?: string;
}

export interface OutboxOptions {
  /** Sink ids to track progress for. Omit for a single-sink outbox (unlabelled lines). */
  sinks?: readonly string[];
  /** The sink that unlabelled (single-sink era) lines belong to. */
  legacySink?: string;
}

/** The part of an outbox a delivery worker needs; a whole single-sink outbox or one sink's view. */
export interface OutboxPort {
  pending(): OutboxEntry[];
  ack(id: string, nowMs: number): void;
  quarantine(id: string, reason: string, nowMs: number): void;
  scheduleRetry(id: string, attempts: number, nextMs: number): void;
  counts(): { pending: number; acked: number; quarantined: number; evicted: number };
}

const SINGLE = "";

export interface OutboxEntry {
  id: string;
  item: DeliveryItem;
  status: OutboxStatus;
  enqueuedMs: number;
  attempts: number;
  nextAttemptMs: number;
  quarantineReason?: string;
}

export interface OutboxBounds {
  maxBytes: number;
  maxAgeMs: number;
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* directory fsync unsupported on some FS — best effort */
  }
}

function appendFsync(file: string, text: string): void {
  const fd = fs.openSync(file, "a", 0o600);
  try {
    const buf = Buffer.from(text, "utf8");
    let w = 0;
    while (w < buf.length) w += fs.writeSync(fd, buf, w, buf.length - w);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Framed terminal record  "<crc32hex>:<maxSegment>:<id>". A torn tail fails
// the crc check and is skipped; retirement drops entries whose journal segments
// are gone; snapshot compaction bounds growth to the unique set.
function encodeTerminal(id: string, maxSeg: number): string {
  const payload = `${maxSeg}:${id}`;
  const crc = crc32(Buffer.from(payload, "utf8")).toString(16).padStart(8, "0");
  return `${crc}:${payload}\n`;
}
function decodeTerminal(line: string): { id: string; maxSeg: number } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const first = trimmed.indexOf(":");
  if (first !== 8) return null;
  const crc = trimmed.slice(0, 8);
  const payload = trimmed.slice(9);
  if (crc32(Buffer.from(payload, "utf8")).toString(16).padStart(8, "0") !== crc) return null;
  const sep = payload.indexOf(":");
  if (sep < 0) return null;
  const maxSeg = Number(payload.slice(0, sep));
  const id = payload.slice(sep + 1);
  if (!Number.isFinite(maxSeg) || !id) return null;
  return { id, maxSeg };
}

export class DurableOutbox implements OutboxPort {
  private logPath: string;
  private terminalPath: string;
  private entries = new Map<string, Entry>();
  private terminalIds = new Map<string, number>(); // id -> max journal segment
  private onDisk = new Set<string>(); // ids durably in terminal.idx (terminalIds may also hold replay-derived ones)
  private bytes = 0;
  private readonly multi: boolean;
  private readonly sinkIds: readonly string[];
  private readonly configured: ReadonlySet<string>;
  private readonly legacySink: string;
  evictions = 0;

  constructor(private readonly dir: string, opts: OutboxOptions = {}) {
    this.logPath = path.join(dir, "outbox.log");
    this.terminalPath = path.join(dir, "terminal.idx");
    const ids = opts.sinks ?? [];
    if (ids.some((id) => typeof id !== "string" || id === SINGLE) || new Set(ids).size !== ids.length) throw new Error("outbox sink ids must be unique, non-empty strings");
    this.multi = ids.length > 0;
    this.sinkIds = this.multi ? [...ids] : [SINGLE];
    this.configured = new Set(this.sinkIds);
    this.legacySink = this.multi ? opts.legacySink ?? SINGLE : SINGLE;
    this.loadTerminal();
    this.replay();
  }

  /** The configured sink ids, in order. A single-sink outbox has none. */
  sinks(): string[] {
    return this.multi ? [...this.sinkIds] : [];
  }

  private loadTerminal(): void {
    try {
      for (const line of fs.readFileSync(this.terminalPath, "utf8").split("\n")) {
        const d = decodeTerminal(line);
        if (d) {
          this.terminalIds.set(d.id, d.maxSeg);
          this.onDisk.add(d.id);
        }
      }
    } catch {
      /* none yet */
    }
  }

  private lineSink(sink: string | undefined): string {
    if (!this.multi) return sink === undefined ? SINGLE : "\0ignored";
    return sink ?? this.legacySink;
  }

  private replay(): void {
    let text = "";
    try {
      text = fs.readFileSync(this.logPath, "utf8");
    } catch {
      return;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let rec: Line;
      try {
        rec = JSON.parse(line) as Line;
      } catch {
        continue; // torn tail line
      }
      if (rec.t === "enqueue") {
        if (!this.entries.has(rec.id)) {
          const targets = rec.sinks && this.multi ? rec.sinks : [this.lineSink(undefined)];
          const slots = new Map<string, SinkSlot>();
          for (const t of targets) slots.set(t, { status: "pending", attempts: 0, nextAttemptMs: 0 });
          this.entries.set(rec.id, { id: rec.id, item: rec.item, enqueuedMs: rec.ms, targets: rec.sinks, slots, status: "pending" });
        }
      } else {
        const e = this.entries.get(rec.id);
        if (!e) continue;
        const slot = e.slots.get(this.lineSink(rec.sink));
        if (!slot || slot.status !== "pending") continue;
        if (rec.t === "ack") slot.status = "acked";
        else if (rec.t === "quarantine") {
          slot.status = "quarantined";
          slot.reason = rec.reason;
        } else if (rec.t === "evict") {
          slot.status = "evicted";
          slot.reason = rec.reason;
        } else if (rec.t === "retry") {
          slot.attempts = rec.attempts;
          slot.nextAttemptMs = rec.nextMs;
        }
      }
    }
    for (const e of this.entries.values()) {
      e.status = this.overall(e);
      if (e.status === "pending") this.bytes += this.entryBytes(e.item);
      else if (!this.terminalIds.has(e.id)) this.terminalIds.set(e.id, this.maxSegOf(e));
    }
  }

  /** Pending while any sink it is for, and that is still configured, has not finished with it. */
  private overall(e: Entry): OutboxStatus {
    let any = false;
    let worst: OutboxStatus = "acked";
    for (const [sink, slot] of e.slots) {
      if (!this.configured.has(sink)) continue;
      any = true;
      if (slot.status === "pending") return "pending";
      if (slot.status === "quarantined" || (slot.status === "evicted" && worst === "acked")) worst = slot.status;
    }
    return any ? worst : "evicted"; // every sink it was for has been removed
  }

  private entryBytes(item: DeliveryItem): number {
    return Buffer.byteLength(JSON.stringify(item.activity), "utf8");
  }

  private maxSegOf(e: Entry): number {
    return typeof e.item.max_segment === "number" ? e.item.max_segment : 0;
  }

  private append(line: Line): void {
    ensureDir(this.dir);
    appendFsync(this.logPath, JSON.stringify(line) + "\n");
  }

  private recordTerminal(id: string, maxSeg: number): void {
    if (!this.onDisk.has(id)) {
      ensureDir(this.dir);
      appendFsync(this.terminalPath, encodeTerminal(id, maxSeg));
      this.onDisk.add(id);
      if (!this.terminalIds.has(id)) this.terminalIds.set(id, maxSeg);
    }
  }

  /** Every id ever emitted — pending or terminal. */
  hasEmitted(id: string): boolean {
    return this.entries.has(id) || this.terminalIds.has(id);
  }
  emittedIds(): string[] {
    return [...new Set([...this.entries.keys(), ...this.terminalIds.keys()])].sort();
  }

  /**
   * Retire terminal ids whose highest source segment is below
   * `minRetainedSegment` — their journal records are gone, so they can never be
   * re-read/re-finalized and are no longer needed as a dedup seed. Rewrites the
   * index atomically (bounded snapshot).
   */
  retireTerminalBelowSegment(minRetainedSegment: number): number {
    let retired = 0;
    const kept: string[] = [];
    for (const [id, seg] of this.terminalIds) {
      if (seg < minRetainedSegment) {
        this.terminalIds.delete(id);
        this.onDisk.delete(id);
        retired += 1;
      } else {
        kept.push(encodeTerminal(id, seg));
      }
    }
    if (retired > 0) this.atomicWriteTerminal(kept);
    return retired;
  }

  /** Snapshot-compact the terminal index (dedup, bounded to unique set). */
  compactTerminal(): void {
    const lines = [...this.terminalIds].map(([id, seg]) => encodeTerminal(id, seg));
    this.atomicWriteTerminal(lines);
  }

  private atomicWriteTerminal(lines: string[]): void {
    ensureDir(this.dir);
    const tmp = `${this.terminalPath}.snap`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      const buf = Buffer.from(lines.join(""), "utf8");
      let w = 0;
      while (w < buf.length) w += fs.writeSync(fd, buf, w, buf.length - w);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.terminalPath);
    fsyncDir(this.dir);
    this.onDisk = new Set([...lines].map((l) => decodeTerminal(l)!.id));
  }

  terminalCount(): number {
    return this.terminalIds.size;
  }

  enqueue(item: DeliveryItem, nowMs: number): boolean {
    if (this.hasEmitted(item.event_id)) return false;
    const targets = this.multi ? [...this.sinkIds] : undefined;
    this.append(targets ? { t: "enqueue", id: item.event_id, item, ms: nowMs, sinks: targets } : { t: "enqueue", id: item.event_id, item, ms: nowMs });
    const slots = new Map<string, SinkSlot>();
    for (const t of this.sinkIds) slots.set(t, { status: "pending", attempts: 0, nextAttemptMs: 0 });
    this.entries.set(item.event_id, { id: item.event_id, item, enqueuedMs: nowMs, targets, slots, status: "pending" });
    this.bytes += this.entryBytes(item);
    return true;
  }

  private label(sink: string): { sink?: string } {
    return this.multi ? { sink } : {};
  }

  /**
   * Finish one sink's slot. If that finishes the record, its id goes to
   * terminal.idx before the outbox.log line (crash-safe order).
   */
  private finish(e: Entry, slot: SinkSlot, status: Exclude<OutboxStatus, "pending">, line: Line): void {
    slot.status = status;
    const next = this.overall(e);
    slot.status = "pending"; // only changes in memory once the line is durable
    if (next !== "pending") this.recordTerminal(e.id, this.maxSegOf(e));
    this.append(line);
    slot.status = status;
    if (next !== "pending" && e.status === "pending") {
      this.bytes -= this.entryBytes(e.item);
      e.status = next;
    }
  }

  private pendingSlot(id: string, sink: string): { e: Entry; slot: SinkSlot } | null {
    const e = this.entries.get(id);
    const slot = e?.slots.get(sink);
    if (!e || !slot || slot.status !== "pending" || !this.configured.has(sink)) return null;
    return { e, slot };
  }

  private ackFor(sink: string, id: string, nowMs: number): void {
    const p = this.pendingSlot(id, sink);
    if (p) this.finish(p.e, p.slot, "acked", { t: "ack", id, ms: nowMs, ...this.label(sink) });
  }

  private quarantineFor(sink: string, id: string, reason: string, nowMs: number): void {
    const p = this.pendingSlot(id, sink);
    if (!p) return;
    p.slot.reason = reason;
    this.finish(p.e, p.slot, "quarantined", { t: "quarantine", id, reason, ms: nowMs, ...this.label(sink) });
  }

  private retryFor(sink: string, id: string, attempts: number, nextMs: number): void {
    const p = this.pendingSlot(id, sink);
    if (!p) return;
    this.append({ t: "retry", id, attempts, nextMs, ...this.label(sink) });
    p.slot.attempts = attempts;
    p.slot.nextAttemptMs = nextMs;
  }

  private evictAll(e: Entry, reason: "age" | "bytes", nowMs: number): void {
    for (const [sink, slot] of e.slots) {
      if (slot.status !== "pending" || !this.configured.has(sink)) continue;
      slot.reason = reason;
      this.finish(e, slot, "evicted", { t: "evict", id: e.id, reason, ms: nowMs, ...this.label(sink) });
    }
    this.evictions += 1;
  }

  private view(e: Entry, sink: string): OutboxEntry {
    const slot = e.slots.get(sink)!;
    return { id: e.id, item: e.item, status: slot.status, enqueuedMs: e.enqueuedMs, attempts: slot.attempts, nextAttemptMs: slot.nextAttemptMs, ...(slot.status === "quarantined" ? { quarantineReason: slot.reason } : {}) };
  }

  private pendingFor(sink: string): OutboxEntry[] {
    if (!this.configured.has(sink)) return [];
    const out: OutboxEntry[] = [];
    for (const e of this.entries.values()) if (e.slots.get(sink)?.status === "pending") out.push(this.view(e, sink));
    return out.sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  private countsFor(sink: string): { pending: number; acked: number; quarantined: number; evicted: number } {
    const c = { pending: 0, acked: 0, quarantined: 0, evicted: 0 };
    for (const e of this.entries.values()) {
      const slot = e.slots.get(sink);
      if (slot) c[slot.status] += 1;
    }
    return c;
  }

  /** One sink's progress, for that sink's delivery worker. */
  forSink(sink: string): OutboxPort {
    if (!this.multi || !this.configured.has(sink)) throw new Error(`no such sink in this outbox: ${sink}`);
    return {
      pending: () => this.pendingFor(sink),
      ack: (id, nowMs) => this.ackFor(sink, id, nowMs),
      quarantine: (id, reason, nowMs) => this.quarantineFor(sink, id, reason, nowMs),
      scheduleRetry: (id, attempts, nextMs) => this.retryFor(sink, id, attempts, nextMs),
      counts: () => this.countsFor(sink),
    };
  }

  // The single-sink API acts on the first configured sink.
  ack(id: string, nowMs: number): void {
    this.ackFor(this.sinkIds[0], id, nowMs);
  }

  quarantine(id: string, reason: string, nowMs: number): void {
    this.quarantineFor(this.sinkIds[0], id, reason, nowMs);
  }

  scheduleRetry(id: string, attempts: number, nextMs: number): void {
    this.retryFor(this.sinkIds[0], id, attempts, nextMs);
  }

  /** Durable byte/age eviction of oldest pending, with a gap record. */
  enforceBounds(bounds: OutboxBounds, nowMs: number): number {
    let dropped = 0;
    const pend = () => [...this.entries.values()].filter((e) => e.status === "pending").sort((a, b) => a.enqueuedMs - b.enqueuedMs);
    // Age eviction: only the sinks that still haven't taken it.
    for (const e of pend()) {
      if (nowMs - e.enqueuedMs > bounds.maxAgeMs) {
        this.evictAll(e, "age", nowMs);
        dropped += 1;
      }
    }
    // Byte-cap eviction, oldest first.
    for (const e of pend()) {
      if (this.bytes <= bounds.maxBytes) break;
      this.evictAll(e, "bytes", nowMs);
      dropped += 1;
    }
    return dropped;
  }

  /** Single-sink: pending records. Several sinks: pending for the first configured sink. */
  pending(): OutboxEntry[] {
    return this.pendingFor(this.sinkIds[0]);
  }

  /** Record-level counts: a record is pending until every sink it is for is done with it. */
  counts(): { pending: number; acked: number; quarantined: number; evicted: number; bytes: number; terminal: number } {
    let pending = 0, acked = 0, quarantined = 0, evicted = 0, bytes = 0;
    for (const e of this.entries.values()) {
      if (e.status === "pending") { pending += 1; bytes += this.entryBytes(e.item); }
      else if (e.status === "acked") acked += 1;
      else if (e.status === "quarantined") quarantined += 1;
      else evicted += 1;
    }
    return { pending, acked, quarantined, evicted, bytes, terminal: this.terminalIds.size };
  }

  /** Per-sink progress for status and doctor. */
  sinkCounts(): Record<string, { pending: number; acked: number; quarantined: number; evicted: number }> {
    const out: Record<string, { pending: number; acked: number; quarantined: number; evicted: number }> = {};
    for (const s of this.sinks()) out[s] = this.countsFor(s);
    return out;
  }

  /** Whether compaction would help (many terminal entries linger in the log). */
  shouldCompact(): boolean {
    const c = this.counts();
    return c.acked + c.quarantined + c.evicted >= 128;
  }

  /**
   * Crash-safe compaction: retain only pending records. All terminal ids are
   * durably in terminal.idx (recorded when they became terminal, or here before
   * the rewrite for records whose sinks were all removed), so dropping them from
   * outbox.log can never cause replay. A pending record keeps its enqueue line
   * and, per sink, either its terminal line or its retry schedule.
   * fsync the temp file and the parent directory around the rename.
   */
  compact(): void {
    ensureDir(this.dir);
    // Several sinks: a record whose sinks were all removed ended without a line; make its id durable first.
    if (this.multi) for (const e of this.entries.values()) if (e.status !== "pending") this.recordTerminal(e.id, this.maxSegOf(e));
    const survivors: string[] = [];
    for (const e of [...this.entries.values()].filter((x) => x.status === "pending").sort((a, b) => (a.id < b.id ? -1 : 1))) {
      survivors.push(JSON.stringify((e.targets ? { t: "enqueue", id: e.id, item: e.item, ms: e.enqueuedMs, sinks: e.targets } : { t: "enqueue", id: e.id, item: e.item, ms: e.enqueuedMs }) satisfies Line));
      for (const [sink, slot] of e.slots) {
        if (!this.configured.has(sink)) continue;
        const l = this.label(sink);
        if (slot.status === "acked") survivors.push(JSON.stringify({ t: "ack", id: e.id, ms: 0, ...l } satisfies Line));
        else if (slot.status === "quarantined") survivors.push(JSON.stringify({ t: "quarantine", id: e.id, reason: slot.reason ?? "", ms: 0, ...l } satisfies Line));
        else if (slot.status === "evicted") survivors.push(JSON.stringify({ t: "evict", id: e.id, reason: slot.reason ?? "", ms: 0, ...l } satisfies Line));
        else if (slot.attempts > 0) survivors.push(JSON.stringify({ t: "retry", id: e.id, attempts: slot.attempts, nextMs: slot.nextAttemptMs, ...l } satisfies Line));
      }
    }
    const tmp = `${this.logPath}.compact`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      const buf = Buffer.from(survivors.length ? survivors.join("\n") + "\n" : "", "utf8");
      let w = 0;
      while (w < buf.length) w += fs.writeSync(fd, buf, w, buf.length - w);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.logPath);
    fsyncDir(this.dir);
    // Drop terminal entries from memory (their identity persists in terminal.idx).
    for (const [id, e] of [...this.entries]) if (e.status !== "pending") this.entries.delete(id);
  }
}

interface Entry {
  id: string;
  item: DeliveryItem;
  enqueuedMs: number;
  /** As written on the enqueue line; absent for unlabelled (single-sink) records. */
  targets?: string[];
  slots: Map<string, SinkSlot>;
  status: OutboxStatus;
}
