// Telemetry requests larger than one journal frame: split into valid OTLP requests, stored as one all-or-nothing
// batch, answered with OTLP/HTTP status codes, and counted when anything is refused or deferred.
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { gzipSync } from "zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestCapture, normalizeAll } from "@gman-ai/activity-core";
import {
  createOtlpReceiver,
  splitOtlpBody,
  readJournal,
  readFrom,
  zeroCursor,
  appendRecord,
  appendBatchSafe,
  acquireDirLock,
  recordTelemetryOutcome,
  readTelemetryOutcomes,
  telemetryOutcomesPath,
  type ReceiverOutcome,
} from "../src";
import { encodeFrame } from "../src/journal/framing";

const SESSION = fs.readFileSync(path.join(__dirname, "..", "..", "gman-activity-core", "test", "fixtures", "otlp-session", "otlp-logs.json"));
const NS = "0123456789abcdef";

let dir: string;
let journal: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-big-"));
  journal = path.join(dir, "journal", "records.log");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A logs export with `n` records of about `size` bytes each, across two resources and two scopes each. */
function logsDoc(n: number, size: number, extra: Record<number, number> = {}): Buffer {
  const resourceLogs = [0, 1].map((r) => ({
    resource: { attributes: [{ key: "service.name", value: { stringValue: `svc-${r}` } }] },
    scopeLogs: [0, 1].map((s) => ({
      scope: { name: `scope-${r}-${s}` },
      logRecords: [] as unknown[],
    })),
  }));
  for (let i = 0; i < n; i++) {
    const rec = { timeUnixNano: String(i), body: { stringValue: `event-${i}` }, attributes: [{ key: "pad", value: { stringValue: "x".repeat(extra[i] ?? size) } }] };
    resourceLogs[i % 2].scopeLogs[(i >> 1) % 2].logRecords.push(rec);
  }
  return Buffer.from(JSON.stringify({ resourceLogs }));
}

/** Every log record in a set of OTLP logs documents, tagged with its resource and scope. */
function flatten(docs: Buffer[]): string[] {
  const out: string[] = [];
  for (const d of docs) {
    for (const rl of JSON.parse(d.toString()).resourceLogs) {
      for (const sl of rl.scopeLogs) {
        for (const lr of sl.logRecords) out.push(`${rl.resource.attributes[0].value.stringValue}|${sl.scope.name}|${lr.body.stringValue}`);
      }
    }
  }
  return out.sort();
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)));
}
function post(port: number, body: Buffer, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/logs", method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
function receiver(outcomes: ReceiverOutcome[], extra: Partial<Parameters<typeof createOtlpReceiver>[0]> = {}) {
  return createOtlpReceiver({ port: 0, journalPath: journal, nodeNs: NS, maxCompressedBytes: 4 * 1024 * 1024, maxDecompressedBytes: 32 * 1024 * 1024, now: () => 1, onOutcome: (o) => outcomes.push(o), ...extra });
}

describe("splitting an OTLP export", () => {
  it("keeps every record once, under its own resource and scope, with every part under the limit", () => {
    const body = logsDoc(400, 2500); // about 1 MB
    const r = splitOtlpBody("otlp-logs", body, 60 * 1024)!;
    expect(r.rejectedRecords).toBe(0);
    expect(r.totalRecords).toBe(400);
    expect(r.parts.length).toBeGreaterThan(10);
    for (const p of r.parts) expect(p.length).toBeLessThanOrEqual(60 * 1024);
    expect(flatten(r.parts)).toEqual(flatten([body]));
  });

  it("normalizes a real captured session to exactly the same activities, split or not", () => {
    const whole = normalizeAll(ingestCapture(SESSION.toString(), { capture_id: "whole", source_kind: "otlp-logs" }));
    const strip = (b: ReturnType<typeof normalizeAll>) => b.sessions.flatMap((s) => s.activities).map((a) => JSON.stringify({ ...a, raw_ref: undefined })).sort();
    for (const cap of [252 * 1024, 64 * 1024, 16 * 1024]) {
      const r = splitOtlpBody("otlp-logs", SESSION, cap)!;
      expect(r.rejectedRecords).toBe(0);
      const records = r.parts.flatMap((p, i) => ingestCapture(p.toString(), { capture_id: `part-${i}`, source_kind: "otlp-logs" }));
      expect(strip(normalizeAll(records))).toEqual(strip(whole));
    }
  });

  it("rejects only a record too large to fit alone, and counts it", () => {
    const body = logsDoc(50, 500, { 7: 100 * 1024 });
    const r = splitOtlpBody("otlp-logs", body, 60 * 1024)!;
    expect(r.rejectedRecords).toBe(1);
    expect(flatten(r.parts)).toEqual(flatten([body]).filter((x) => !x.endsWith("|event-7")));
  });

  it("splits traces the same way, and returns null for anything that isn't an export request", () => {
    const spans = Array.from({ length: 100 }, (_, i) => ({ name: `s${i}`, attributes: [{ key: "pad", value: { stringValue: "y".repeat(2000) } }] }));
    const body = Buffer.from(JSON.stringify({ resourceSpans: [{ resource: {}, scopeSpans: [{ scope: { name: "t" }, spans }] }] }));
    const r = splitOtlpBody("otlp-traces", body, 30 * 1024)!;
    expect(r.parts.length).toBeGreaterThan(5);
    expect(r.parts.flatMap((p) => JSON.parse(p.toString()).resourceSpans[0].scopeSpans[0].spans.map((s: any) => s.name))).toEqual(spans.map((s) => s.name));
    expect(splitOtlpBody("otlp-logs", Buffer.from("not json"), 1024)).toBeNull();
    expect(splitOtlpBody("otlp-logs", Buffer.from('{"resourceSpans":[]}'), 1024)).toBeNull();
  });
});

describe("batches in the journal are all or nothing", () => {
  const parts = [Buffer.from('{"resourceLogs":[{"p":0}]}'), Buffer.from('{"resourceLogs":[{"p":1}]}'), Buffer.from('{"resourceLogs":[{"p":2}]}')];
  const frames = (id: string) => parts.map((p, i) => encodeFrame({ v: 1, capture_id: `${NS}.c${i}`, kind: "otlp-logs", original_bytes: p.length, truncated: false, at_ms: 1, batch: { id, part: i, parts: 3 } }, p));
  const write = (bufs: Buffer[]) => {
    fs.mkdirSync(path.dirname(journal), { recursive: true, mode: 0o700 });
    fs.appendFileSync(journal, Buffer.concat(bufs), { mode: 0o600 });
  };

  it("a whole batch is read as its parts, once", async () => {
    const r = await appendBatchSafe(journal, NS, "otlp-logs", parts, { atMs: 1 });
    expect(r.rejected).toBeUndefined();
    const read = readJournal(journal);
    expect(read.records.map((x) => x.payload.toString())).toEqual(parts.map(String));
    expect(read.abandonedBatchFrames).toBe(0);
    expect(readFrom(journal, read.cursor).records).toHaveLength(0);
  });

  it("a batch still being written is held back, then read whole once it's complete", () => {
    const f = frames("b1");
    write([f[0], f[1], f[2].subarray(0, 20)]); // writer mid-write: two parts and a torn third
    const first = readFrom(journal, zeroCursor());
    expect(first.records).toHaveLength(0);
    expect(first.cursor.byteOffset).toBe(0);
    fs.appendFileSync(journal, f[2].subarray(20));
    const second = readFrom(journal, first.cursor);
    expect(second.records.map((x) => x.header.batch?.part)).toEqual([0, 1, 2]);
  });

  it("a batch whose writer died is never passed on, and doesn't block what comes after", () => {
    const f = frames("b2");
    write([f[0], f[1]]); // crash before the third part
    expect(readFrom(journal, zeroCursor()).records).toHaveLength(0);
    appendRecord(journal, NS, "hook", Buffer.from('{"after":true}'), { originalBytes: 14, truncated: false, atMs: 2 });
    const r = readFrom(journal, zeroCursor());
    expect(r.records.map((x) => x.payload.toString())).toEqual(['{"after":true}']);
    expect(r.abandonedBatchFrames).toBe(2);
  });

  it("an unfinished batch at the end of a sealed segment is dropped", () => {
    const f = frames("b3");
    write([f[0]]);
    appendRecord(journal, NS, "hook", Buffer.from('{"next":1}'), { originalBytes: 10, truncated: false, atMs: 2, maxSegmentBytes: 1 }); // rotates
    const r = readJournal(journal);
    expect(r.records.map((x) => x.payload.toString())).toEqual(['{"next":1}']);
    expect(r.abandonedBatchFrames).toBe(1);
  });
});

describe("receiver answers in OTLP/HTTP terms", () => {
  it("a 1 MB request is stored in full, as one batch, and answered 200", async () => {
    const out: ReceiverOutcome[] = [];
    const server = receiver(out);
    const port = await listen(server);
    const body = logsDoc(400, 2500);
    const res = await post(port, body);
    expect(res.status).toBe(200);
    const recs = readJournal(journal).records;
    expect(recs.length).toBeGreaterThan(1);
    expect(new Set(recs.map((r) => r.header.batch?.id)).size).toBe(1);
    expect(flatten(recs.map((r) => r.payload))).toEqual(flatten([body]));
    expect(out).toEqual([]);
    server.close();
  });

  it("the same works gzipped, and a real session's export is stored whole", async () => {
    const out: ReceiverOutcome[] = [];
    const server = receiver(out);
    const port = await listen(server);
    expect((await post(port, gzipSync(SESSION), { "content-encoding": "gzip" })).status).toBe(200);
    const records = readJournal(journal).records.flatMap((r, i) => ingestCapture(r.payload.toString(), { capture_id: `p${i}`, source_kind: "otlp-logs" }));
    expect(records.length).toBe(ingestCapture(SESSION.toString(), { capture_id: "w", source_kind: "otlp-logs" }).length);
    server.close();
  });

  it("one record too large for any frame: the rest are stored, the reply says how many were rejected", async () => {
    const out: ReceiverOutcome[] = [];
    const server = receiver(out, { maxFrameBytes: 64 * 1024 });
    const port = await listen(server);
    const res = await post(port, logsDoc(50, 2000, { 7: 100 * 1024 }));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).partialSuccess.rejectedLogRecords).toBe(1);
    expect(flatten(readJournal(journal).records.map((r) => r.payload))).toHaveLength(49);
    expect(out).toEqual([{ outcome: "lost", kind: "otlp-logs", reason: "record_too_large", records: 1 }]);
    server.close();
  });

  it("nothing storable: 413, nothing stored; a large body that isn't OTLP JSON: 400", async () => {
    const out: ReceiverOutcome[] = [];
    const server = receiver(out, { maxFrameBytes: 64 * 1024 });
    const port = await listen(server);
    expect((await post(port, logsDoc(1, 100 * 1024))).status).toBe(413);
    expect((await post(port, Buffer.alloc(200 * 1024, 0x41))).status).toBe(400);
    expect(readJournal(journal).records).toHaveLength(0);
    expect(out.map((o) => o.reason)).toEqual(["record_too_large", "unreadable"]);
    server.close();
  });

  it("a busy journal answers 503 with Retry-After, and the resend is stored once", async () => {
    const out: ReceiverOutcome[] = [];
    const server = receiver(out, { journalLockWaitMs: 150 });
    const port = await listen(server);
    fs.mkdirSync(path.dirname(journal), { recursive: true, mode: 0o700 });
    const release = await acquireDirLock(path.dirname(journal), { staleMs: 60_000, waitMs: 0 });
    const body = logsDoc(400, 2500);
    const busy = await post(port, body);
    expect(busy.status).toBe(503);
    expect(busy.headers["retry-after"]).toBe("1");
    expect(readJournal(journal).records).toHaveLength(0);
    await release!();
    expect((await post(port, body)).status).toBe(200);
    expect(flatten(readJournal(journal).records.map((r) => r.payload))).toEqual(flatten([body]));
    expect(out).toEqual([{ outcome: "retry", kind: "otlp-logs", reason: "journal_busy" }]);
    server.close();
  });

  it("small requests are still stored as received, byte for byte, in one frame", async () => {
    const server = receiver([]);
    const port = await listen(server);
    const body = logsDoc(3, 100);
    expect((await post(port, body)).status).toBe(200);
    const recs = readJournal(journal).records;
    expect(recs).toHaveLength(1);
    expect(recs[0].header.batch).toBeUndefined();
    expect(recs[0].payload.equals(body)).toBe(true);
    server.close();
  });
});

describe("outcome counters", () => {
  it("accumulate per reason in a 0600 file, and a loosened file reads as empty", () => {
    recordTelemetryOutcome(dir, { outcome: "lost", kind: "otlp-logs", reason: "record_too_large", records: 2 }, 100);
    recordTelemetryOutcome(dir, { outcome: "lost", kind: "otlp-logs", reason: "record_too_large", records: 1 }, 200);
    recordTelemetryOutcome(dir, { outcome: "retry", kind: "otlp-logs", reason: "journal_busy" }, 300);
    const t = readTelemetryOutcomes(dir);
    expect(t.lost["otlp-logs:record_too_large"]).toEqual({ requests: 2, records: 3, first_ms: 100, last_ms: 200 });
    expect(t.retried["otlp-logs:journal_busy"].requests).toBe(1);
    expect(fs.statSync(telemetryOutcomesPath(dir)).mode & 0o777).toBe(0o600);
    fs.chmodSync(telemetryOutcomesPath(dir), 0o644);
    expect(readTelemetryOutcomes(dir).lost).toEqual({});
  });
});
