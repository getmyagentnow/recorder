// Sealed-segment journal GC. A sealed (non-active)
// segment is deleted only when all of:
//   - it is older than maxAgeMs (default 24h >> the 60s finality hard-timeout,
//     so every bucket touching it has already finalized → terminal in the
//     outbox; deleting it cannot cause an open bucket to lose early records);
//   - both the capture cursor and the raw-mirror cursor have advanced to a
//     later segment (fully consumed and mirrored);
//   - it is not the active (highest) segment.

import fs from "fs";
import { listSegments, segmentPath } from "./writer";

export interface JournalGcOptions {
  maxAgeMs: number;
  now: () => number;
  /** Lowest segment index still needed by any consumer (capture/raw cursors). */
  minSafeSegment: number;
}

export interface JournalGcResult {
  removedSegments: number;
  removedBytes: number;
  /** Lowest segment index still on disk after GC (for terminal-index retirement). */
  lowestRetainedSegment: number;
}

export function gcJournalSegments(journalBase: string, opts: JournalGcOptions): JournalGcResult {
  const segs = listSegments(journalBase);
  if (segs.length <= 1) return { removedSegments: 0, removedBytes: 0, lowestRetainedSegment: segs[0] ?? 0 };
  const active = segs[segs.length - 1];
  let removedSegments = 0;
  let removedBytes = 0;
  const removed = new Set<number>();
  const now = opts.now();
  for (const idx of segs) {
    if (idx === active) continue; // never the active segment
    if (idx >= opts.minSafeSegment) continue; // still needed by a consumer/open bucket
    const p = segmentPath(journalBase, idx);
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (now - st.mtimeMs <= opts.maxAgeMs) continue; // too young
    try {
      fs.rmSync(p, { force: true });
      removedSegments += 1;
      removedBytes += st.size;
      removed.add(idx);
    } catch {
      /* ignore */
    }
  }
  const remaining = segs.filter((s) => !removed.has(s));
  const lowestRetainedSegment = remaining.length ? Math.min(...remaining) : active;
  return { removedSegments, removedBytes, lowestRetainedSegment };
}
