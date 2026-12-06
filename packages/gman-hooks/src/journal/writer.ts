// Single append-only journal writer with segment rotation. One framed
// append per record; the whole frame is written in a single fully-drained
// write; oversized payloads are rejected before write.

import fs from "fs";
import path from "path";
import type { JournalHeader, CaptureSourceKind } from "../types";
import { encodeFrame } from "./framing";
import { newCaptureId } from "../ids";

// Cross-process append serialization via a directory lock on
// <journal dir>.lock (runtime/dir-lock.ts). An abandoned lock is reclaimed through
// runtime/lock-reclaim.ts, so two writers racing to reclaim it can't both get in;
// proper-lockfile's own stale reclaim could let them.
//
// `appendRecordSafe` is the serialized, fail-open entry point for concurrent
// writers (hook processes, the OTLP receiver): it acquires the lock, does the
// sync append, and releases. If the lock cannot be acquired it drops the record
// (telemetry loss) and never throws — a lock problem must never fail the agent.
import { acquireDirLock } from "../runtime/dir-lock";

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000; // about what the previous 500 backed-off retries allowed

/** Acquire the append lock on the journal directory, or return null (fail-open). */
async function acquireAppendLock(journalDir: string, waitMs = LOCK_WAIT_MS): Promise<(() => Promise<void>) | null> {
  fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  try {
    return await acquireDirLock(journalDir, {
      staleMs: LOCK_STALE_MS, // a crashed holder's lock is reclaimed after this
      refreshMs: 2000, // a live long holder is never judged abandoned
      waitMs,
    });
  } catch {
    return null; // contention/timeout/error — caller drops the record, fail-open
  }
}

/** Run `fn` while holding the append lock (fail-open: runs unlocked if it can't acquire). */
export async function withAppendLock<T>(journalDir: string, fn: () => T | Promise<T>): Promise<T> {
  const release = await acquireAppendLock(journalDir);
  try {
    return await fn();
  } finally {
    if (release) {
      try { await release(); } catch { /* already released/compromised — safe */ }
    }
  }
}

/**
 * Serialized append for concurrent writers. Returns the AppendResult, or a
 * `rejected: "lock"` result if the lock could not be acquired (fail-open drop).
 */
export async function appendRecordSafe(
  journalBase: string,
  nodeNs: string,
  kind: CaptureSourceKind,
  payload: Buffer,
  opts: AppendOptions
): Promise<AppendResult> {
  const journalDir = path.dirname(journalBase);
  const release = await acquireAppendLock(journalDir, opts.lockWaitMs);
  if (!release) {
    return { capture_id: opts.captureId ?? newCaptureId(nodeNs), bytes: 0, segment: segmentPath(journalBase, 0), rejected: "lock" };
  }
  try {
    return appendRecord(journalBase, nodeNs, kind, payload, opts);
  } finally {
    try { await release(); } catch { /* already released/compromised — safe */ }
  }
}

export interface BatchAppendResult {
  capture_ids: string[];
  bytes: number;
  segment: string;
  rejected?: "oversized" | "lock";
}

/**
 * Append the parts of one split request as consecutive frames of a batch, under one lock hold and in one write, so
 * no other frame can land between them. Readers ignore a batch until every part is there, which makes a crash
 * mid-write leave nothing behind rather than half a request.
 */
export async function appendBatchSafe(
  journalBase: string,
  nodeNs: string,
  kind: CaptureSourceKind,
  parts: Buffer[],
  opts: Omit<AppendOptions, "captureId" | "originalBytes" | "truncated">
): Promise<BatchAppendResult> {
  const maxFrame = opts.maxFrameBytes ?? 256 * 1024;
  const batchId = newCaptureId(nodeNs);
  const captureIds = parts.map(() => newCaptureId(nodeNs));
  const frames = parts.map((payload, i) =>
    encodeFrame({ v: 1, capture_id: captureIds[i], kind, original_bytes: payload.length, truncated: false, at_ms: opts.atMs, batch: { id: batchId, part: i, parts: parts.length } }, payload)
  );
  if (frames.some((f) => f.length > maxFrame)) return { capture_ids: [], bytes: 0, segment: segmentPath(journalBase, 0), rejected: "oversized" };
  const all = Buffer.concat(frames);
  const release = await acquireAppendLock(path.dirname(journalBase), opts.lockWaitMs);
  if (!release) return { capture_ids: [], bytes: 0, segment: segmentPath(journalBase, 0), rejected: "lock" };
  try {
    ensureDir(path.dirname(journalBase));
    // The whole batch goes in one segment, so a reader never has to follow a batch across a rotation.
    const { path: segPath } = activeSegment(journalBase, opts.maxSegmentBytes ?? 16 * 1024 * 1024, all.length);
    const fd = openSegmentSafe(segPath);
    try {
      writeAll(fd, all);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return { capture_ids: captureIds, bytes: all.length, segment: segPath };
  } finally {
    try { await release(); } catch { /* already released/compromised — safe */ }
  }
}

export interface AppendResult {
  capture_id: string;
  bytes: number;
  segment: string;
  rejected?: "oversized" | "lock";
}

export interface AppendOptions {
  originalBytes: number;
  truncated: boolean;
  atMs: number;
  captureId?: string;
  maxFrameBytes?: number;
  /** Rotate to a new segment when the active one would exceed this. */
  maxSegmentBytes?: number;
  /** How long a serialized append waits for the journal lock before giving up. */
  lockWaitMs?: number;
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Active segment path = <journalBase>.<nnnn>. Segment 0 is <journalBase>. */
export function segmentPath(journalBase: string, index: number): string {
  return index === 0 ? journalBase : `${journalBase}.${String(index).padStart(4, "0")}`;
}

/** List existing segment indices in order. */
export function listSegments(journalBase: string): number[] {
  const dir = path.dirname(journalBase);
  const base = path.basename(journalBase);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const idx: number[] = [];
  for (const n of names) {
    if (n === base) idx.push(0);
    else {
      const m = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(\\d{4})$`).exec(n);
      if (m) idx.push(Number(m[1]));
    }
  }
  return idx.sort((a, b) => a - b);
}

function activeSegment(journalBase: string, maxSegmentBytes: number, frameLen: number): { path: string; index: number } {
  const segs = listSegments(journalBase);
  let index = segs.length ? segs[segs.length - 1] : 0;
  let p = segmentPath(journalBase, index);
  let size = 0;
  try {
    size = fs.statSync(p).size;
  } catch {
    /* new */
  }
  if (size > 0 && size + frameLen > maxSegmentBytes) {
    index += 1;
    p = segmentPath(journalBase, index);
  }
  return { path: p, index };
}

/** Write all bytes, looping until the OS accepts the full frame. */
function writeAll(fd: number, buf: Buffer): void {
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written);
  }
}

export function appendRecord(
  journalBase: string,
  nodeNs: string,
  kind: CaptureSourceKind,
  payload: Buffer,
  opts: AppendOptions
): AppendResult {
  ensureDir(path.dirname(journalBase));
  const capture_id = opts.captureId ?? newCaptureId(nodeNs);
  const maxFrame = opts.maxFrameBytes ?? 256 * 1024;
  const maxSeg = opts.maxSegmentBytes ?? 16 * 1024 * 1024;

  const header: JournalHeader = {
    v: 1,
    capture_id,
    kind,
    original_bytes: opts.originalBytes,
    truncated: opts.truncated,
    at_ms: opts.atMs,
  };
  const frame = encodeFrame(header, payload);
  if (frame.length > maxFrame) {
    // Refuse to write a frame that the reader would reject as corruption.
    return { capture_id, bytes: 0, segment: segmentPath(journalBase, 0), rejected: "oversized" };
  }
  // Note: this is the unlocked primitive. Concurrent multi-process writers must
  // go through `appendRecordSafe` (journal dir lock serialized). Single-process
  // callers (tests, in-daemon sequential appends) may call this directly.
  const { path: segPath } = activeSegment(journalBase, maxSeg, frame.length);
  const fd = openSegmentSafe(segPath);
  try {
    writeAll(fd, frame);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { capture_id, bytes: frame.length, segment: segPath };
}

/**
 * Open a journal segment for append without following a substituted path, then
 * validate the actual descriptor: regular file, current-user owner, mode 0600.
 * A symlinked segment (ELOOP under O_NOFOLLOW), a foreign owner, or a loosened
 * mode refuses the append — the path-level predicate upstream cannot be raced
 * past this descriptor check.
 */
function openSegmentSafe(p: string): number {
  const fd = fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`journal segment is not a regular file: ${p}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid) throw new Error(`journal segment is not owned by the current user: ${p}`);
    if ((st.mode & 0o777) !== 0o600) throw new Error(`journal segment has unsafe mode ${(st.mode & 0o777).toString(8)} (want 600): ${p}`);
    return fd;
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}
