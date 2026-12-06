import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendRecord, readJournal, encodeFrame, scanFrames, crc32, MAGIC } from "../src";

let dir: string;
let journal: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-journal-"));
  journal = path.join(dir, "journal", "records.log");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("journal framing + writer + reader", () => {
  it("round-trips a framed record", () => {
    appendRecord(journal, "node1", "hook", Buffer.from('{"hook_event_name":"SessionStart"}'), {
      originalBytes: 34,
      truncated: false,
      atMs: 1000,
    });
    const r = readJournal(journal);
    expect(r.records).toHaveLength(1);
    expect(r.corruptRecords).toBe(0);
    expect(r.records[0].header.kind).toBe("hook");
    expect(r.records[0].payload.toString()).toContain("SessionStart");
  });

  it("assigns increasing offsets usable as delivery cursors", () => {
    appendRecord(journal, "n", "hook", Buffer.from("a"), { originalBytes: 1, truncated: false, atMs: 1 });
    appendRecord(journal, "n", "hook", Buffer.from("bb"), { originalBytes: 2, truncated: false, atMs: 2 });
    const r = readJournal(journal);
    expect(r.records[0].offset).toBe(0);
    expect(r.records[1].offset).toBeGreaterThan(0);
  });

  it("detects a torn/interleaved record via CRC and resyncs at the next magic", () => {
    // Two good frames with a garbage splice in the middle (simulated interleave).
    const f1 = encodeFrame({ v: 1, capture_id: "n.1", kind: "hook", original_bytes: 1, truncated: false, at_ms: 1 }, Buffer.from("x"));
    const f2 = encodeFrame({ v: 1, capture_id: "n.2", kind: "hook", original_bytes: 1, truncated: false, at_ms: 2 }, Buffer.from("y"));
    const garbage = Buffer.concat([MAGIC, Buffer.from([0, 0, 0, 5, 0, 0, 0, 3, 9, 9, 9, 9])]); // bad lengths/crc
    const buf = Buffer.concat([f1, garbage, f2]);
    const scan = scanFrames(buf);
    expect(scan.frames.length).toBe(2); // both good frames recovered
    expect(scan.corruptRecords).toBeGreaterThanOrEqual(1);
  });

  it("treats an incomplete tail (mid-write) as not-yet-consumed, not corrupt", () => {
    const f = encodeFrame({ v: 1, capture_id: "n.1", kind: "hook", original_bytes: 1, truncated: false, at_ms: 1 }, Buffer.from("z"));
    const partial = f.subarray(0, f.length - 3); // last bytes still being written
    const scan = scanFrames(partial);
    expect(scan.frames.length).toBe(0);
    expect(scan.corruptRecords).toBe(0);
    expect(scan.consumed).toBe(0);
  });

  it("crc32 is stable", () => {
    expect(crc32(Buffer.from("hello"))).toBe(crc32(Buffer.from("hello")));
    expect(crc32(Buffer.from("hello"))).not.toBe(crc32(Buffer.from("world")));
  });
});
