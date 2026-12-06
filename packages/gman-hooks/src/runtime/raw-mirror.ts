// Incremental raw mirroring. Reads only journal records past a
// persisted cursor. The cursor advances past a record only when it is durably
// stored, already exists immutably, or a durable gap record was written — a
// failed store never becomes a silent hole. Gaps are counted + surfaced in
// doctor and never followed through symlinks (raw-store uses lstat + O_NOFOLLOW).

import fs from "fs";
import path from "path";
import { readFrom, zeroCursor, type JournalCursor } from "../journal/reader";
import { putRaw, type RawStoreOptions } from "../capture/raw-store";

export interface RawMirror {
  mirror(): { written: number; skipped: number; gaps: number };
  gapCount(): number;
}

function loadCursor(file: string): JournalCursor {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as JournalCursor;
  } catch {
    return zeroCursor();
  }
}
function saveCursor(file: string, c: JournalCursor): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function appendGap(file: string, captureId: string, reason: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, "a", 0o600);
  try {
    const buf = Buffer.from(JSON.stringify({ capture_id: captureId, reason }) + "\n", "utf8");
    let w = 0;
    while (w < buf.length) w += fs.writeSync(fd, buf, w, buf.length - w);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function countRawGaps(gapsFile: string): number {
  try {
    return fs.readFileSync(gapsFile, "utf8").split("\n").filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

export function makeRawMirror(journalBase: string, cursorFile: string, storeOpts: RawStoreOptions): RawMirror {
  const gapsFile = path.join(path.dirname(cursorFile), "raw-gaps.log");
  return {
    gapCount() {
      return countRawGaps(gapsFile);
    },
    mirror() {
      const cursor = loadCursor(cursorFile);
      const r = readFrom(journalBase, cursor);
      let written = 0, skipped = 0, gaps = 0;
      for (const rec of r.records) {
        try {
          const res = putRaw(storeOpts, rec.header.capture_id, 0, rec.payload);
          if (res === "written") written += 1;
          else skipped += 1; // already exists immutably — durable
        } catch (e) {
          // A store failure becomes a durable gap record before we advance
          // past it, so the missing raw object is visible, not silent.
          appendGap(gapsFile, rec.header.capture_id, String((e as Error)?.message ?? "put_failed").slice(0, 80));
          gaps += 1;
        }
      }
      // Only now (every record durably stored, present, or gap-recorded) advance.
      if (r.records.length > 0) saveCursor(cursorFile, r.cursor);
      return { written, skipped, gaps };
    },
  };
}
