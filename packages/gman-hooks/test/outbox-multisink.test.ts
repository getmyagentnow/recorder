import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeliveryWorker, DurableOutbox } from "../src";
import type { DeliveryItem } from "../src";
import type { ActivityEnvelope, ActivitySink, SinkOutcome, SinkResult } from "@gman-ai/activity-core";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-multi-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SID = "8f0c2a7e-1b2c-4d5e-9f60-718293a4b5c6";
const item = (id: string, seg = 0): DeliveryItem => ({ event_id: id, session_id: SID, activity: { event_id: id, activity_type: "tool.call" }, source_offsets: [0], max_segment: seg });
const outboxDir = () => path.join(dir, "outbox");
const logLines = () => fs.readFileSync(path.join(outboxDir(), "outbox.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const terminal = () => (fs.existsSync(path.join(outboxDir(), "terminal.idx")) ? fs.readFileSync(path.join(outboxDir(), "terminal.idx"), "utf8") : "");

/** A sink whose answer can be changed between pumps; records what it received. */
class ScriptedSink implements ActivitySink {
  received: string[] = [];
  outcome: SinkOutcome = "ack";
  constructor(readonly id: string, readonly maxBatch = 1) {}
  async deliver(batch: readonly ActivityEnvelope[]): Promise<SinkResult[]> {
    if (this.outcome === "retry" && batch.length && this.throwOnRetry) throw new Error("down");
    this.received.push(...batch.map((b) => b.event_id));
    return batch.map((b) => ({ event_id: b.event_id, outcome: this.outcome, reason: this.outcome }));
  }
  throwOnRetry = false;
  async health() {
    return { ok: true, detail: "" };
  }
}

const worker = (outbox: DurableOutbox, sink: ScriptedSink) =>
  new DeliveryWorker({ outbox: outbox.forSink(sink.id), sink, rand: () => 0.5, stateFile: path.join(dir, `w-${sink.id}.json`) });

describe("multi-sink outbox", () => {
  it("a paused sink keeps records pending for itself without holding back another sink", async () => {
    const outbox = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    const cloud = new ScriptedSink("cloud");
    const pg = new ScriptedSink("pg", 50);
    pg.outcome = "pause";
    outbox.enqueue(item("e1"), 0);
    outbox.enqueue(item("e2"), 0);
    const wc = worker(outbox, cloud), wp = worker(outbox, pg);
    await wc.pump(0);
    await wp.pump(0);
    expect(cloud.received).toEqual(["e1", "e2"]);
    expect(wc.pendingCount()).toBe(0);
    expect(wp.snapshot().paused).toBe(true);
    expect(wp.pendingCount()).toBe(2);
    expect(outbox.counts().pending).toBe(2); // not terminal until pg has them too
    expect(terminal()).toBe("");
    expect(outbox.sinkCounts()).toEqual({ cloud: { pending: 0, acked: 2, quarantined: 0, evicted: 0 }, pg: { pending: 2, acked: 0, quarantined: 0, evicted: 0 } });

    // pg comes back: it gets both, in one batch; now they're terminal.
    pg.outcome = "ack";
    wp.resume();
    await wp.pump(1);
    expect(pg.received).toEqual(["e1", "e2", "e1", "e2"]); // first (paused) batch + the redelivery
    expect(outbox.counts()).toMatchObject({ pending: 0, acked: 2 });
    expect(terminal().trim().split("\n")).toHaveLength(2);
  });

  it("per-sink progress survives a restart, including retry schedules", async () => {
    let outbox = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    outbox.enqueue(item("e1"), 0);
    outbox.forSink("cloud").ack("e1", 1);
    outbox.forSink("pg").scheduleRetry("e1", 3, 99_000);
    outbox = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    expect(outbox.forSink("cloud").pending()).toEqual([]);
    expect(outbox.forSink("pg").pending()).toMatchObject([{ id: "e1", attempts: 3, nextAttemptMs: 99_000 }]);
  });

  it("writes labelled lines; a single-sink outbox writes exactly the old unlabelled format", () => {
    const multi = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    multi.enqueue(item("e1"), 5);
    multi.forSink("pg").ack("e1", 6);
    expect(logLines()).toEqual([
      { t: "enqueue", id: "e1", item: item("e1"), ms: 5, sinks: ["cloud", "pg"] },
      { t: "ack", id: "e1", ms: 6, sink: "pg" },
    ]);
    fs.rmSync(outboxDir(), { recursive: true });
    const single = new DurableOutbox(outboxDir());
    single.enqueue(item("e1"), 5);
    single.scheduleRetry("e1", 1, 10);
    single.ack("e1", 6);
    expect(logLines()).toEqual([
      { t: "enqueue", id: "e1", item: item("e1"), ms: 5 },
      { t: "retry", id: "e1", attempts: 1, nextMs: 10 },
      { t: "ack", id: "e1", ms: 6 },
    ]);
  });

  it("a sink added later receives only records finalized after it was added", () => {
    const single = new DurableOutbox(outboxDir());
    single.enqueue(item("old-pending"), 0);
    single.enqueue(item("old-acked"), 0);
    single.ack("old-acked", 1);
    // The user adds Postgres; the existing local sink owns the unlabelled history.
    const multi = new DurableOutbox(outboxDir(), { sinks: ["local", "pg"], legacySink: "local" });
    multi.enqueue(item("new"), 2);
    expect(multi.forSink("local").pending().map((e) => e.id)).toEqual(["new", "old-pending"]);
    expect(multi.forSink("pg").pending().map((e) => e.id)).toEqual(["new"]);
    expect(multi.forSink("local").counts().acked).toBe(1);
  });

  it("removing a sink releases records that only it was waiting for", () => {
    let outbox = new DurableOutbox(outboxDir(), { sinks: ["local", "pg"] });
    outbox.enqueue(item("e1"), 0);
    outbox.forSink("local").ack("e1", 1);
    expect(outbox.counts().pending).toBe(1);
    outbox = new DurableOutbox(outboxDir(), { sinks: ["local"] });
    expect(outbox.counts().pending).toBe(0);
    outbox.compact();
    // Compaction dropped it from the log, but its id stays emitted: never re-finalized and re-sent.
    expect(logLines()).toEqual([]);
    expect(new DurableOutbox(outboxDir(), { sinks: ["local"] }).hasEmitted("e1")).toBe(true);
  });

  it("compaction keeps a pending record's per-sink state and drops finished ones", () => {
    let outbox = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    outbox.enqueue(item("done"), 0);
    outbox.enqueue(item("half"), 0);
    outbox.forSink("cloud").ack("done", 1);
    outbox.forSink("pg").ack("done", 1);
    outbox.forSink("cloud").ack("half", 1);
    outbox.forSink("pg").scheduleRetry("half", 2, 50);
    outbox.compact();
    expect(logLines().map((l) => `${l.t}:${l.id}:${l.sink ?? ""}`)).toEqual(["enqueue:half:", "ack:half:cloud", "retry:half:pg"]);
    outbox = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    expect(outbox.forSink("cloud").pending()).toEqual([]);
    expect(outbox.forSink("pg").pending()).toMatchObject([{ id: "half", attempts: 2, nextAttemptMs: 50 }]);
    expect(outbox.hasEmitted("done")).toBe(true);
  });

  it("age eviction drops a record only for the sink that never took it, and says so", () => {
    const outbox = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    outbox.enqueue(item("e1"), 0);
    outbox.forSink("cloud").ack("e1", 1);
    outbox.enforceBounds({ maxBytes: 1e9, maxAgeMs: 1000 }, 5000);
    expect(outbox.sinkCounts()).toEqual({ cloud: { pending: 0, acked: 1, quarantined: 0, evicted: 0 }, pg: { pending: 0, acked: 0, quarantined: 0, evicted: 1 } });
    expect(logLines().filter((l) => l.t === "evict")).toEqual([{ t: "evict", id: "e1", reason: "age", ms: 5000, sink: "pg" }]);
    expect(outbox.counts().pending).toBe(0);
  });

  it("a crash after terminal.idx but before the last ack line redelivers once, never loses", async () => {
    let outbox = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    outbox.enqueue(item("e1"), 0);
    outbox.forSink("cloud").ack("e1", 1);
    outbox.forSink("pg").ack("e1", 2);
    // Simulate the crash: drop the final ack line, keep terminal.idx.
    const log = path.join(outboxDir(), "outbox.log");
    const kept = fs.readFileSync(log, "utf8").trimEnd().split("\n").slice(0, -1).join("\n") + "\n";
    fs.writeFileSync(log, kept);
    outbox = new DurableOutbox(outboxDir(), { sinks: ["cloud", "pg"] });
    expect(outbox.forSink("pg").pending().map((e) => e.id)).toEqual(["e1"]);
    expect(outbox.forSink("cloud").pending()).toEqual([]);
  });

  it("a sink that throws gets a retry with backoff; the other sink is unaffected", async () => {
    const outbox = new DurableOutbox(outboxDir(), { sinks: ["a", "b"] });
    const a = new ScriptedSink("a", 10), b = new ScriptedSink("b");
    a.outcome = "retry";
    a.throwOnRetry = true;
    outbox.enqueue(item("e1"), 0);
    await worker(outbox, a).pump(0);
    await worker(outbox, b).pump(0);
    expect(outbox.forSink("a").pending()).toMatchObject([{ id: "e1", attempts: 1 }]);
    expect(outbox.forSink("b").pending()).toEqual([]);
  });

  it("refuses duplicate or empty sink ids", () => {
    expect(() => new DurableOutbox(outboxDir(), { sinks: ["a", "a"] })).toThrow();
    expect(() => new DurableOutbox(outboxDir(), { sinks: [""] })).toThrow();
  });
});
