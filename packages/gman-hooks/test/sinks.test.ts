import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureService, DeliveryWorker, DurableOutbox, GatewaySink, LocalFileSink, appendRecord } from "../src";
import type { DeliveryItem } from "../src";
import { FakeIngest } from "./fake-ingest";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-sink-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SID = "8f0c2a7e-1b2c-4d5e-9f60-718293a4b5c6";
const env = (id: string, session = SID) => ({ event_id: id, session_id: session, activity: { event_id: id, activity_type: "tool.call" } });
const item = (id: string, session = SID): DeliveryItem => ({ event_id: id, session_id: session, activity: { event_id: id, activity_type: "tool.call" }, source_offsets: [0] });
const lines = (f: string) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean);

describe("LocalFileSink", () => {
  it("writes one JSONL line per record, 0600, and acks", async () => {
    const sink = new LocalFileSink(path.join(dir, "sessions"));
    const r = await sink.deliver([env("e1"), env("e2")]);
    expect(r.map((x) => x.outcome)).toEqual(["ack", "ack"]);
    const f = sink.fileFor(SID);
    expect(lines(f).map((l) => JSON.parse(l).event_id)).toEqual(["e1", "e2"]);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dir, "sessions")).mode & 0o777).toBe(0o700);
  });

  it("is idempotent by event_id, including across a restart", async () => {
    const a = new LocalFileSink(path.join(dir, "sessions"));
    await a.deliver([env("e1")]);
    expect((await a.deliver([env("e1")]))[0].outcome).toBe("duplicate");
    const b = new LocalFileSink(path.join(dir, "sessions")); // fresh process
    expect((await b.deliver([env("e1"), env("e2")])).map((x) => x.outcome)).toEqual(["duplicate", "ack"]);
    expect(lines(b.fileFor(SID))).toHaveLength(2);
  });

  it("tolerates a torn final line from a crash and re-appends that record", async () => {
    const s = new LocalFileSink(path.join(dir, "sessions"));
    await s.deliver([env("e1")]);
    fs.appendFileSync(s.fileFor(SID), '{"event_id":"e2","sess');
    const fresh = new LocalFileSink(path.join(dir, "sessions"));
    expect((await fresh.deliver([env("e2")]))[0].outcome).toBe("ack");
  });

  it("refuses a session id that could escape the directory", async () => {
    const s = new LocalFileSink(path.join(dir, "sessions"));
    expect((await s.deliver([env("e1", "../../etc/x")]))[0].outcome).toBe("reject");
  });

  it("drives the worker: acks the outbox and replays nothing twice", async () => {
    const outbox = new DurableOutbox(path.join(dir, "outbox"));
    const sink = new LocalFileSink(path.join(dir, "sessions"));
    const w = new DeliveryWorker({ outbox, sink, rand: () => 0.5, stateFile: path.join(dir, "w.json") });
    outbox.enqueue(item("e1"), 0);
    outbox.enqueue(item("e2"), 0);
    await w.pump(0);
    expect(w.pendingCount()).toBe(0);
    expect(w.snapshot().delivered).toBe(2);
    expect(lines(sink.fileFor(SID))).toHaveLength(2);
  });
});

describe("GatewaySink keeps the original classification", () => {
  const target = { baseUrl: "http://127.0.0.1:9999" };
  it("2xx ack, 409 duplicate, 403 pause (stops the batch), 500 retry with Retry-After, 422 reject", async () => {
    const statuses = [200, 409, 500, 422, 403, 200];
    const fake = new FakeIngest({ scriptStatus: (i) => statuses[i], scriptHeaders: (i) => (i === 2 ? { "retry-after": "3" } : undefined) });
    const sink = new GatewaySink(target, fake.fetcher);
    const r = await sink.deliver(["a", "b", "c", "d", "e", "f"].map((x) => env(x)));
    expect(r.map((x) => x.outcome)).toEqual(["ack", "duplicate", "retry", "reject", "pause"]);
    expect(r[2].retryAfterMs).toBe(3000);
    expect(r[4].reason).toBe("credential_rejected_403");
  });
});

describe("enrolled-session filter (machine-wide telemetry, per-project hooks)", () => {
  const NS = "0123456789abcdef";
  const ENROLLED = "11111111-1111-4111-8111-111111111111";
  const OTHER = "22222222-2222-4222-8222-222222222222";
  const cfg = { settlementMs: 1000, abandonmentMs: 600000 };
  function setup() {
    const journal = path.join(dir, "journal", "records.log");
    const hook = (obj: unknown, at: number) => appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify(obj)), { originalBytes: 0, truncated: false, atMs: at });
    const apiRequest = (session: string, rid: string, at: number) => {
      const attrs = { "session.id": session, "event.name": "api_request", model: "m", input_tokens: "1", output_tokens: "2", request_id: rid, "event.timestamp": new Date(at).toISOString() };
      const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries(attrs).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
      appendRecord(journal, NS, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs: at });
    };
    const svc = new CaptureService(journal, path.join(dir, "outbox"), path.join(dir, "state", "c.json"), cfg, undefined, { requireHookEvidence: true, holdMs: 5000 });
    return { hook, apiRequest, svc };
  }

  it("keeps telemetry for a session that has hook records; drops a session that never does", () => {
    const { hook, apiRequest, svc } = setup();
    hook({ session_id: ENROLLED, hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, 1000);
    apiRequest(ENROLLED, "r1", 1100);
    apiRequest(OTHER, "r2", 1100);
    svc.rebuild();
    const first = svc.settle(5000);
    const sessions = new Set(first.map((i) => (i.activity as any).source.source_session_id));
    expect(sessions.has(ENROLLED)).toBe(true);
    expect(sessions.has(OTHER)).toBe(false);
    expect(svc.heldCount()).toBeGreaterThan(0);
    expect(svc.settle(20000)).toHaveLength(0); // hold expired
    expect(svc.heldCount()).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "state", "c.json"), "utf8")).unenrolledDropped).toBeGreaterThan(0);
  });

  it("releases held telemetry when the session's first hook record arrives late", () => {
    const { hook, apiRequest, svc } = setup();
    apiRequest(ENROLLED, "r1", 1000);
    svc.rebuild();
    expect(svc.settle(3000)).toHaveLength(0);
    expect(svc.heldCount()).toBe(1);
    hook({ session_id: ENROLLED, hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, 3500);
    svc.poll();
    const later = svc.settle(4000);
    expect(later.some((i) => (i.activity as any).activity_type === "llm.request")).toBe(true);
  });

  it("is off unless asked for: without the filter every session is kept", () => {
    const journal = path.join(dir, "journal", "records.log");
    const attrs = { "session.id": OTHER, "event.name": "api_request", model: "m", request_id: "r9" };
    const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries(attrs).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
    appendRecord(journal, NS, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs: 1000 });
    const svc = new CaptureService(journal, path.join(dir, "outbox"), path.join(dir, "state", "c.json"), cfg);
    svc.rebuild();
    expect(svc.settle(5000).length).toBeGreaterThan(0);
  });
});
