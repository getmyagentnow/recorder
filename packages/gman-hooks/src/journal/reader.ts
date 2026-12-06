// Journal reader with segment awareness + bounded incremental reads.
// A JournalCursor = {segment index, byte offset within that segment, global
// record offset}. Reads only the unconsumed tail of the active segment plus any
// newer segments — never the whole history on every poll.

import fs from "fs";
import type { JournalRecord } from "../types";
import { scanFrames, type DecodedFrame } from "./framing";
import { listSegments, segmentPath } from "./writer";

export interface JournalCursor {
  /** Segment index currently being consumed. */
  segment: number;
  /** Byte offset within that segment already consumed. */
  byteOffset: number;
  /** Monotonic global record counter — becomes JournalRecord.offset. */
  globalOffset: number;
}

export function zeroCursor(): JournalCursor {
  return { segment: 0, byteOffset: 0, globalOffset: 0 };
}

export interface ReadResult {
  records: JournalRecord[];
  corruptRecords: number;
  /** Frames of split requests that were never completed (the writer died mid-batch); never passed on. */
  abandonedBatchFrames: number;
  cursor: JournalCursor;
}

/**
 * Pass on a split request only once all its parts are present, in order, with nothing between them. The writer
 * puts a batch in one segment with one write under the journal lock, so:
 *   - a batch still incomplete at the end of the active segment may still be being written: hold it back
 *     (`holdFrom`), and read it again next time;
 *   - anything else that interrupts a batch (another frame, a gap from a torn part, the end of a sealed segment)
 *     means its writer died: drop the parts already seen.
 */
export function gateBatches(frames: DecodedFrame[], segmentIsActive: boolean): { pass: DecodedFrame[]; holdFrom: number | null; abandoned: number } {
  const pass: DecodedFrame[] = [];
  let abandoned = 0;
  let open: { id: string; parts: number; frames: DecodedFrame[] } | null = null;
  for (const f of frames) {
    const b = f.header.batch;
    if (open && (!b || b.id !== open.id || b.part !== open.frames.length)) {
      abandoned += open.frames.length;
      open = null;
    }
    if (!b) {
      pass.push(f);
      continue;
    }
    if (!open) {
      if (b.part !== 0 || !(b.parts >= 1)) {
        abandoned += 1; // a later part whose start was lost
        continue;
      }
      open = { id: b.id, parts: b.parts, frames: [] };
    }
    open.frames.push(f);
    if (open.frames.length === open.parts) {
      pass.push(...open.frames);
      open = null;
    }
  }
  if (open) {
    if (segmentIsActive) return { pass, holdFrom: open.frames[0].offset, abandoned };
    abandoned += open.frames.length;
  }
  return { pass, holdFrom: null, abandoned };
}

/**
 * Read new records from `cursor` forward across segments. Each fully-consumed
 * segment advances to the next; the active segment is read from its unconsumed
 * offset only. Torn tails stay unconsumed until completed.
 */
export function readFrom(journalBase: string, cursor: JournalCursor, maxFrameBytes = 256 * 1024): ReadResult {
  const segs = listSegments(journalBase);
  const records: JournalRecord[] = [];
  let corrupt = 0;
  let abandoned = 0;
  let cur: JournalCursor = { ...cursor };

  const maxSeg = segs.length ? segs[segs.length - 1] : 0;
  while (cur.segment <= maxSeg) {
    const p = segmentPath(journalBase, cur.segment);
    let buf: Buffer;
    try {
      buf = fs.readFileSync(p);
    } catch {
      // segment not present yet
      if (cur.segment < maxSeg) {
        cur = { segment: cur.segment + 1, byteOffset: 0, globalOffset: cur.globalOffset };
        continue;
      }
      break;
    }
    const scan = scanFrames(buf, cur.byteOffset, maxFrameBytes);
    const isActive = cur.segment === maxSeg;
    const gate = gateBatches(scan.frames, isActive);
    for (const f of gate.pass) {
      records.push({ header: f.header, payload: f.payload, offset: cur.globalOffset, segment: cur.segment });
      cur.globalOffset += 1;
    }
    corrupt += scan.corruptRecords;
    abandoned += gate.abandoned;
    cur.byteOffset = gate.holdFrom ?? scan.consumed;

    if (isActive) break; // stop at the active segment's current tail
    // Sealed segment fully consumed → advance.
    cur = { segment: cur.segment + 1, byteOffset: 0, globalOffset: cur.globalOffset };
  }
  return { records, corruptRecords: corrupt, abandonedBatchFrames: abandoned, cursor: cur };
}

/** Convenience: read everything from the start. */
export function readJournal(journalBase: string, maxFrameBytes = 256 * 1024): ReadResult {
  return readFrom(journalBase, zeroCursor(), maxFrameBytes);
}
