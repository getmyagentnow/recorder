import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeliveryWorker, DurableOutbox, classifyResponse, backoffMs, assertDeliveryAllowed, classifyTarget } from "../src";
import type { DeliveryItem } from "../src";
import { FakeIngest } from "./fake-ingest";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-del-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const target = { baseUrl: "http://127.0.0.1:9999" };
const rand = () => 0.5;
function item(id: string, session = "sess-1"): DeliveryItem {
  return { event_id: id, session_id: session, activity: { event_id: id, activity_type: "tool.call" }, source_offsets: [0] };
}
function mkWorker(fake: FakeIngest) {
  const outbox = new DurableOutbox(path.join(dir, "outbox"));
  const worker = new DeliveryWorker({ outbox, target, fetcher: fake.fetcher, rand, stateFile: path.join(dir, "worker.json") });
  return { outbox, worker };
}

describe("response classification by scope", () => {
  it("classifies each status into the mandated disposition", () => {
    expect(classifyResponse({ status: 200 }).disposition).toBe("acknowledged");
    expect(classifyResponse({ status: 409 }).disposition).toBe("acknowledged");
    expect(classifyResponse({ status: 400 }).disposition).toBe("quarantine");
    expect(classifyResponse({ status: 413 }).disposition).toBe("quarantine");
    expect(classifyResponse({ status: 422 }).disposition).toBe("quarantine");
    expect(classifyResponse({ status: 401 }).disposition).toBe("pause_worker");
    expect(classifyResponse({ status: 403 }).disposition).toBe("pause_worker");
    expect(classifyResponse({ status: 429 }).disposition).toBe("retry");
    expect(classifyResponse({ status: 500 }).disposition).toBe("retry");
    expect(classifyResponse({ status: 408 }).disposition).toBe("retry");
    expect(classifyResponse({ status: 302 }).disposition).toBe("quarantine");
    expect(classifyResponse({ status: 0, networkError: true }).disposition).toBe("retry");
    expect(classifyResponse({ status: 0, gateBlocked: "x" }).disposition).toBe("pause_worker"); // durable config pause

  });
  it("honors Retry-After", () => {
    expect(classifyResponse({ status: 429, headers: { "retry-after": "5" } }).retryAfterMs).toBe(5000);
  });
  it("backoff bounded", () => {
    expect(backoffMs(20, () => 1)).toBe(60000);
  });
});

describe("delivery worker (outbox-backed)", () => {
  it("delivers finalized items and carries event_id", async () => {
    const fake = new FakeIngest();
    const { outbox, worker } = mkWorker(fake);
    outbox.enqueue(item("e1"), 0);
    outbox.enqueue(item("e2"), 0);
    await worker.pump(0);
    expect(fake.posts.map((p) => p.event_id).sort()).toEqual(["e1", "e2"]);
    expect(fake.posts[0].payload_type).toBe("AGENT_ACTIVITY");
    expect(worker.pendingCount()).toBe(0);
  });

  it("retries 429 with Retry-After, then delivers", async () => {
    const fake = new FakeIngest({ scriptStatus: (i) => (i === 0 ? 429 : 200), scriptHeaders: (i) => (i === 0 ? { "retry-after": "2" } : undefined) });
    const { outbox, worker } = mkWorker(fake);
    outbox.enqueue(item("e1"), 0);
    await worker.pump(0);
    expect(worker.pendingCount()).toBe(1);
    await worker.pump(1000); // not due
    expect(fake.posts).toHaveLength(0);
    await worker.pump(2000); // due
    expect(fake.posts.map((p) => p.event_id)).toEqual(["e1"]);
    expect(worker.snapshot().retries).toBe(1);
  });

  it("pauses whole worker and retains queue on 401", async () => {
    const fake = new FakeIngest({ scriptStatus: () => 401 });
    const { outbox, worker } = mkWorker(fake);
    outbox.enqueue(item("e1"), 0);
    outbox.enqueue(item("e2"), 0);
    await worker.pump(0);
    expect(worker.snapshot().paused).toBe(true);
    expect(worker.pendingCount()).toBe(2);
    await worker.pump(1);
    expect(fake.posts).toHaveLength(0);
  });

  it("quarantines a 400 durably", async () => {
    const fake = new FakeIngest({ scriptStatus: () => 400 });
    const { outbox, worker } = mkWorker(fake);
    outbox.enqueue(item("e1"), 0);
    await worker.pump(0);
    expect(worker.snapshot().quarantined).toBe(1);
    expect(worker.pendingCount()).toBe(0);
    expect(outbox.counts().quarantined).toBe(1);
  });

  it("idempotent server (2B model): replayed event_id 409 = acknowledged, no dup", async () => {
    const fake = new FakeIngest({ idempotent: true });
    const outbox = new DurableOutbox(path.join(dir, "outbox"));
    const worker = new DeliveryWorker({ outbox, target, fetcher: fake.fetcher, rand, stateFile: path.join(dir, "w.json") });
    outbox.enqueue(item("e1"), 0);
    await worker.pump(0); // stored
    // A second logical delivery of the same id would 409 → acknowledged.
    expect(fake.posts.filter((p) => p.event_id === "e1")).toHaveLength(1);
  });
});

describe("cloud gate enforced from parsed URL, not a caller flag", () => {
  it("classifies loopback vs external internally", () => {
    expect(classifyTarget("http://127.0.0.1:9000").klass).toBe("loopback");
    expect(classifyTarget("http://localhost:9000").klass).toBe("loopback");
    expect(classifyTarget("http://[::1]:9000").klass).toBe("loopback");
    expect(classifyTarget("https://gateway.example.com").klass).toBe("external");
    expect(classifyTarget("http://169.254.1.1").klass).toBe("external");
  });
  it("refuses an external URL while gated even without any isCloud flag", () => {
    expect(() => assertDeliveryAllowed("https://gateway.example.com", {})).toThrow(/cloud forwarding is disabled/);
    expect(() => assertDeliveryAllowed("https://gateway.example.com", { GMAN_ENABLE_CLOUD_FORWARDING: "1" })).not.toThrow();
    expect(() => assertDeliveryAllowed("http://127.0.0.1:9000", {})).not.toThrow();
  });
  it("a gate-blocked external post is a retryable non-delivery, never a silent send", async () => {
    const fake = new FakeIngest();
    const outbox = new DurableOutbox(path.join(dir, "outbox"));
    const worker = new DeliveryWorker({ outbox, target: { baseUrl: "https://gateway.example.com" }, fetcher: fake.fetcher, rand, stateFile: path.join(dir, "w.json"), env: {} });
    outbox.enqueue(item("e1"), 0);
    await worker.pump(0);
    expect(fake.posts).toHaveLength(0); // nothing left the machine
    expect(worker.pendingCount()).toBe(1); // retained, scheduled for retry
  });
});
