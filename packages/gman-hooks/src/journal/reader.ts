// Journal reader with segment awareness + bounded incremental reads.
// A JournalCursor = {segment index, byte offset within that segment, global
// record offset}. Reads only the unconsumed tail of the active segment plus any
// newer segments — never the whole history on every poll.

import fs from "fs";
import type { JournalRecord } from "../types";
import { scanFrames } from "./framing";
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
  cursor: JournalCursor;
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
    for (const f of scan.frames) {
      records.push({ header: f.header, payload: f.payload, offset: cur.globalOffset, segment: cur.segment });
      cur.globalOffset += 1;
    }
    corrupt += scan.corruptRecords;
    cur.byteOffset = scan.consumed;

    const isActive = cur.segment === maxSeg;
    if (isActive) break; // stop at the active segment's current tail
    // Sealed segment fully consumed → advance.
    cur = { segment: cur.segment + 1, byteOffset: 0, globalOffset: cur.globalOffset };
  }
  return { records, corruptRecords: corrupt, cursor: cur };
}

/** Convenience: read everything from the start. */
export function readJournal(journalBase: string, maxFrameBytes = 256 * 1024): ReadResult {
  return readFrom(journalBase, zeroCursor(), maxFrameBytes);
}
