// Crash safety and bounds: terminal-id-safe compaction, durable outbox bounds, a receiver that
// never answers 2xx without a stored frame, idempotent raw mirroring, a safe singleton lifecycle.
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { gzipSync } from "zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DurableOutbox, CaptureService, appendRecord, createOtlpReceiver, readJournal,
  putRaw, makeRawMirror, acquireSingleton, stopDaemon, SingletonLockError, isAlive,
} from "../src";
import type { DeliveryItem } from "../src";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-r2-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const NS = "0123456789abcdef";
const CAP = "0123456789abcdef.aabbccddeeff0011";
function item(id: string): DeliveryItem {
  return { event_id: id, session_id: S, activity: { event_id: id, activity_type: "tool.call" }, source_offsets: [0] };
}

describe("terminal-ID-safe compaction (no replay)", () => {
  it("acked + compacted event is not re-emitted after reconstruction", () => {
    const outDir = path.join(dir, "outbox");
    const ob = new DurableOutbox(outDir);
    ob.enqueue(item("e1"), 0);
    ob.ack("e1", 1);
    ob.compact(); // drops the acked entry from outbox.log
    // The permanent terminal index still remembers it.
    expect(new DurableOutbox(outDir).hasEmitted("e1")).toBe(true);
    // A CaptureService seeded from this outbox must treat e1 as already emitted.
    const svc = new CaptureService(path.join(dir, "j.log"), outDir, path.join(dir, "c.json"), { settlementMs: 1, abandonmentMs: 1 });
    expect(svc.outbox.hasEmitted("e1")).toBe(true);
  });

  it("full journal-driven replay does not resurrect a delivered+compacted event", () => {
    const journal = path.join(dir, "journal", "records.log");
    const outDir = path.join(dir, "outbox");
    appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify({ session_id: S, hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/w/a.txt" }, duration_ms: 3, cwd: "/w" })), { originalBytes: 0, truncated: false, atMs: 1000 });
    const svc1 = new CaptureService(journal, outDir, path.join(dir, "c.json"), { settlementMs: 1, abandonmentMs: 1 });
    svc1.rebuild();
    const first = svc1.settle(5000);
    expect(first).toHaveLength(1);
    svc1.outbox.ack(first[0].event_id, 5001);
    svc1.outbox.compact();
    // Restart: journal unchanged, outbox compacted.
    const svc2 = new CaptureService(journal, outDir, path.join(dir, "c.json"), { settlementMs: 1, abandonmentMs: 1 });
    svc2.rebuild();
    expect(svc2.settle(9999)).toHaveLength(0); // no replay of the delivered event
  });
});

describe("terminal index is framed, torn-tail-safe, and bounded", () => {
  function seg(id: string, s: number): DeliveryItem {
    return { event_id: id, session_id: S, activity: { event_id: id, activity_type: "tool.call" }, source_offsets: [0], max_segment: s };
  }
  it("survives a torn tail line and retires ids below the retained segment", () => {
    const outDir = path.join(dir, "outbox");
    const ob = new DurableOutbox(outDir);
    ob.enqueue(seg("old", 1), 0); ob.ack("old", 1);   // max_segment 1
    ob.enqueue(seg("new", 5), 2); ob.ack("new", 3);   // max_segment 5
    ob.compact(); // production flow: terminal entries leave outbox.log, live in terminal.idx
    // Append a torn/garbage line to terminal.idx — must be skipped on reload.
    fs.appendFileSync(path.join(outDir, "terminal.idx"), "GARBAGE-NO-CRC\n");
    const reloaded = new DurableOutbox(outDir);
    expect(reloaded.hasEmitted("old")).toBe(true);
    expect(reloaded.hasEmitted("new")).toBe(true);
    // Retire everything whose journal segment is gone (retained >= 3).
    const retired = reloaded.retireTerminalBelowSegment(3);
    expect(retired).toBe(1); // "old" (seg 1) retired; "new" (seg 5) kept
    const after = new DurableOutbox(outDir);
    expect(after.hasEmitted("old")).toBe(false);
    expect(after.hasEmitted("new")).toBe(true);
  });
});

describe("raw-mirror store failure becomes a visible durable gap", () => {
  it("records a gap (not a silent hole) when a payload cannot be stored", () => {
    const journal = path.join(dir, "journal", "records.log");
    const cursor = path.join(dir, "raw-cursor.json");
    // A non-canonical capture id (nodeNs 'bad' is not 16 hex) makes putRaw throw.
    appendRecord(journal, "bad", "hook", Buffer.from("x"), { originalBytes: 1, truncated: false, atMs: 1 });
    const mirror = makeRawMirror(journal, cursor, { root: path.join(dir, "raw"), maxAgeMs: 1e9, maxBytes: 1e9, now: () => 0 });
    const res = mirror.mirror();
    expect(res.gaps).toBe(1);
    expect(res.written).toBe(0);
    expect(mirror.gapCount()).toBe(1); // durable, visible in doctor
  });
});

describe("durable outbox bounds", () => {
  it("evicts oldest pending past the byte cap with a gap record + counter", () => {
    const ob = new DurableOutbox(path.join(dir, "outbox"));
    const bytes = Buffer.byteLength(JSON.stringify(item("x").activity));
    ob.enqueue(item("e1"), 0);
    ob.enqueue(item("e2"), 1);
    ob.enqueue(item("e3"), 2);
    const dropped = ob.enforceBounds({ maxBytes: bytes * 2 + 1, maxAgeMs: 1e9 }, 3);
    expect(dropped).toBeGreaterThanOrEqual(1);
    expect(ob.evictions).toBe(dropped);
    // Evicted ids are terminal (never re-enqueued/replayed).
    expect(ob.hasEmitted("e1")).toBe(true);
  });
  it("evicts by age", () => {
    const ob = new DurableOutbox(path.join(dir, "outbox"));
    ob.enqueue(item("e1"), 0);
    const dropped = ob.enforceBounds({ maxBytes: 1e9, maxAgeMs: 100 }, 1000);
    expect(dropped).toBe(1);
  });
});

describe("receiver never 2xx without a stored frame", () => {
  function listen(server: http.Server): Promise<number> {
    return new Promise((r) => server.listen(0, "127.0.0.1", () => r((server.address() as any).port)));
  }
  function post(port: number, p: string, body: Buffer, headers: Record<string, string> = {}): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: p, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => { res.on("data", () => {}); res.on("end", () => resolve(res.statusCode ?? 0)); });
      req.on("error", reject); req.end(body);
    });
  }

  it("a single record larger than the journal frame gets 413 and stores nothing", async () => {
    const journal = path.join(dir, "journal", "records.log");
    // Frame 64KB; one ~300KB record can't be split small enough to store.
    const server = createOtlpReceiver({ port: 0, journalPath: journal, nodeNs: NS, maxCompressedBytes: 1e7, maxDecompressedBytes: 32 * 1024 * 1024, maxFrameBytes: 64 * 1024, now: () => 1 });
    const port = await listen(server);
    const big = Buffer.from(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [{ key: "pad", value: { stringValue: "z".repeat(300 * 1024) } }] }] }] }] }));
    const status = await post(port, "/v1/logs", big);
    expect(status).toBe(413); // nothing storable — not 200
    expect(readJournal(journal).records).toHaveLength(0);
    server.close();
  });

  it("a gzip bomb is aborted mid-stream (413), stores nothing", async () => {
    const journal = path.join(dir, "journal", "records.log");
    // The decompressed cap is what stops a bomb; 1 MiB here so the 2 MiB inflation crosses it.
    const server = createOtlpReceiver({ port: 0, journalPath: journal, nodeNs: NS, maxCompressedBytes: 1e7, maxDecompressedBytes: 1024 * 1024, maxFrameBytes: 64 * 1024, now: () => 1 });
    const port = await listen(server);
    const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x41)); // small compressed, huge inflated
    const status = await post(port, "/v1/logs", bomb, { "content-encoding": "gzip" });
    expect(status).toBe(413);
    expect(readJournal(journal).records).toHaveLength(0);
    server.close();
  });

  it("a within-limits body gets 200 and is stored", async () => {
    const journal = path.join(dir, "journal", "records.log");
    const server = createOtlpReceiver({ port: 0, journalPath: journal, nodeNs: NS, maxCompressedBytes: 1e7, maxDecompressedBytes: 32 * 1024 * 1024, maxFrameBytes: 256 * 1024, now: () => 1 });
    const port = await listen(server);
    const status = await post(port, "/v1/logs", Buffer.from(JSON.stringify({ resourceLogs: [] })));
    expect(status).toBe(200);
    expect(readJournal(journal).records).toHaveLength(1);
    server.close();
  });
});

describe("idempotent, immutable raw mirroring", () => {
  it("re-storing the same object is a no-op and does not refresh mtime", async () => {
    const root = path.join(dir, "raw");
    expect(putRaw({ root, maxAgeMs: 1e9, maxBytes: 1e9, now: () => 0 }, CAP, 0, Buffer.from("v1"))).toBe("written");
    const mtime1 = fs.statSync(path.join(root, CAP, "0.bin")).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    expect(putRaw({ root, maxAgeMs: 1e9, maxBytes: 1e9, now: () => 0 }, CAP, 0, Buffer.from("v2-ignored"))).toBe("exists");
    const mtime2 = fs.statSync(path.join(root, CAP, "0.bin")).mtimeMs;
    expect(mtime2).toBe(mtime1); // immutable — retention clock not reset
    expect(fs.readFileSync(path.join(root, CAP, "0.bin")).toString()).toBe("v1"); // content unchanged
  });

  it("incremental mirror only processes new journal records", () => {
    const journal = path.join(dir, "journal", "records.log");
    const cursor = path.join(dir, "raw-cursor.json");
    const root = path.join(dir, "raw");
    const mirror = makeRawMirror(journal, cursor, { root, maxAgeMs: 1e9, maxBytes: 1e9, now: () => 0 });
    appendRecord(journal, NS, "hook", Buffer.from("a"), { originalBytes: 1, truncated: false, atMs: 1 });
    expect(mirror.mirror().written).toBe(1);
    expect(mirror.mirror().written).toBe(0); // nothing new
    appendRecord(journal, NS, "hook", Buffer.from("b"), { originalBytes: 1, truncated: false, atMs: 2 });
    expect(mirror.mirror().written).toBe(1); // only the new one
  });
});

describe("safe singleton lifecycle", () => {
  it("refuses a double start while the first is alive", () => {
    const a = acquireSingleton(dir, 0);
    expect(() => acquireSingleton(dir, 1)).toThrow(SingletonLockError);
    a.release();
    const b = acquireSingleton(dir, 2); // reclaimable after release
    b.release();
  });

  it("stop refuses when the pidfile identity doesn't match a fresh heartbeat", () => {
    // pidfile for this live process, but no/updated heartbeat → identity mismatch.
    const { record } = acquireSingleton(dir, 0);
    expect(record.pid).toBe(process.pid);
    const res = stopDaemon(dir, 1000, 5000, () => { throw new Error("must not signal"); });
    expect(res.ok).toBe(false);
    expect(["identity_mismatch", "stale_heartbeat"]).toContain(res.reason);
  });

  it("stop signals only when pid + token + fresh heartbeat agree", () => {
    const { record } = acquireSingleton(dir, 0);
    // Heartbeat must carry the same token as the pidfile (authority files are 0600).
    fs.writeFileSync(path.join(dir, "heartbeat.json"), JSON.stringify({ pid: process.pid, token: record.token, updatedMs: 1000, receiverListening: true }), { mode: 0o600 });
    let signalled: number | null = null;
    const res = stopDaemon(dir, 1200, 5000, (pid) => { signalled = pid; });
    expect(res.ok).toBe(true);
    expect(signalled).toBe(process.pid);
  });

  it("stop refuses when the heartbeat token does not match the pidfile (forged pidfile)", () => {
    const { record } = acquireSingleton(dir, 0);
    fs.writeFileSync(path.join(dir, "heartbeat.json"), JSON.stringify({ pid: process.pid, token: "WRONG-" + record.token, updatedMs: 1000, receiverListening: true }), { mode: 0o600 });
    const res = stopDaemon(dir, 1200, 5000, () => { throw new Error("must not signal a token mismatch"); });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("identity_mismatch");
  });

  it("stop cleans up and reports when the pid is dead", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "daemon.pid"), JSON.stringify({ pid: 999999, token: "ab", startedMs: 0 }), { mode: 0o600 });
    const res = stopDaemon(dir, 1000);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("not_running_cleaned");
    expect(isAlive(999999)).toBe(false);
  });

  it("unsafe pid/heartbeat authority is never absence: typed refusal, file preserved, no reclaim", () => {
    // loose-mode pidfile → authority_unsafe, file kept
    fs.mkdirSync(dir, { recursive: true });
    const pidPath = path.join(dir, "daemon.pid");
    fs.writeFileSync(pidPath, JSON.stringify({ pid: process.pid, token: "ab", startedMs: 0 }), { mode: 0o644 });
    let res = stopDaemon(dir, 1000, 5000, () => { throw new Error("must not signal"); });
    expect(res.reason).toBe("authority_unsafe");
    expect(fs.existsSync(pidPath)).toBe(true);
    // symlinked pidfile → authority_unsafe
    fs.unlinkSync(pidPath);
    const ext = path.join(dir, "ext.json");
    fs.writeFileSync(ext, JSON.stringify({ pid: process.pid, token: "ab", startedMs: 0 }), { mode: 0o600 });
    fs.symlinkSync(ext, pidPath);
    res = stopDaemon(dir, 1000, 5000, () => { throw new Error("must not signal"); });
    expect(res.reason).toBe("authority_unsafe");
    // singleton acquisition refuses to reclaim over unsafe authority
    fs.unlinkSync(pidPath);
    fs.writeFileSync(pidPath, "{ not json", { mode: 0o600 });
    fs.writeFileSync(path.join(dir, "daemon.lock"), "", { mode: 0o600 });
    expect(() => acquireSingleton(dir, 0)).toThrow(/unsafe|corrupt/);
    expect(fs.readFileSync(pidPath, "utf8")).toBe("{ not json");
    // unsafe-mode heartbeat with a valid live pidfile → authority_unsafe (never identity guess)
    fs.unlinkSync(pidPath);
    fs.unlinkSync(path.join(dir, "daemon.lock"));
    const { record } = acquireSingleton(dir, 0);
    fs.writeFileSync(path.join(dir, "heartbeat.json"), JSON.stringify({ pid: process.pid, token: record.token, updatedMs: 1000 }), { mode: 0o644 });
    res = stopDaemon(dir, 1200, 5000, () => { throw new Error("must not signal"); });
    expect(res.reason).toBe("authority_unsafe");
  });
});
