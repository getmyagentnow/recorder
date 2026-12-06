import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runHook, drainBounded, readJournal } from "../src";

let dir: string;
let journal: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-hook-"));
  journal = path.join(dir, "journal", "records.log");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function streamOf(bytes: Buffer, chunkSize = 7): Readable {
  let i = 0;
  return new Readable({
    read() {
      if (i >= bytes.length) return this.push(null);
      this.push(bytes.subarray(i, i + chunkSize));
      i += chunkSize;
    },
  });
}

describe("hook entry", () => {
  it("appends a normal payload untruncated", async () => {
    const payload = Buffer.from('{"hook_event_name":"PreToolUse","session_id":"s","tool_use_id":"t","tool_name":"Read"}');
    const res = await runHook("hook", streamOf(payload), { journalPath: journal, nodeNs: "n", prefixBytes: 1024, now: () => 5 });
    expect(res.truncated).toBe(false);
    expect(res.original_bytes).toBe(payload.length);
    const r = readJournal(journal);
    expect(r.records[0].payload.equals(payload)).toBe(true);
  });

  it("drains stdin to EOF but keeps only the bounded prefix, exact original count", async () => {
    const big = Buffer.alloc(50 * 1024, 0x41); // 50KB of 'A'
    const out = await drainBounded(streamOf(big, 4096), 8 * 1024);
    expect(out.prefix.length).toBe(8 * 1024); // only prefix retained (bounded memory)
    expect(out.originalBytes).toBe(50 * 1024); // but full length counted
    expect(out.truncated).toBe(true);
  });

  it("records truncation marker + original byte count in the journal header", async () => {
    const big = Buffer.alloc(20 * 1024, 0x42);
    const res = await runHook("hook", streamOf(big), { journalPath: journal, nodeNs: "n", prefixBytes: 4096, now: () => 9 });
    expect(res.truncated).toBe(true);
    expect(res.original_bytes).toBe(20 * 1024);
    const r = readJournal(journal);
    expect(r.records[0].header.truncated).toBe(true);
    expect(r.records[0].header.original_bytes).toBe(20 * 1024);
    expect(r.records[0].payload.length).toBe(4096);
  });
});
