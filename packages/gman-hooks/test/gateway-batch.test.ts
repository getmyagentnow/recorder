import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BATCH_RECHECK_MS, DeliveryWorker, DurableOutbox, GatewaySink, chunkForBatch } from "../src";
import type { DeliveryItem } from "../src";
import { FakeIngest } from "./fake-ingest";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-batch-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SID = "8f0c2a7e-1b2c-4d5e-9f60-718293a4b5c6";
const target = { baseUrl: "http://127.0.0.1:9999" };
const env = (id: string, pad = 0) => ({ event_id: id, session_id: SID, activity: { event_id: id, activity_type: "tool.call", ...(pad ? { pad: "x".repeat(pad) } : {}) } });
const ids = (n: number, prefix = "e") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const item = (id: string): DeliveryItem => ({ event_id: id, session_id: SID, activity: { event_id: id, activity_type: "tool.call" }, source_offsets: [0] });

describe("GatewaySink batch delivery", () => {
  it("sends 250 records as three requests of 100/100/50 and acks every one", async () => {
    const fake = new FakeIngest({ batch: true });
    const sink = new GatewaySink(target, fake.fetcher);
    const r = await sink.deliver(ids(250).map((x) => env(x)));
    expect(fake.batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(fake.callCount).toBe(0); // no single-event posts
    expect(r).toHaveLength(250);
    expect(r.every((x) => x.outcome === "ack")).toBe(true);
    expect(r.map((x) => x.event_id)).toEqual(ids(250));
  });

  it("maps per-item statuses; unknown or missing results retry rather than discard", async () => {
    const forced: Record<string, string> = { b: "duplicate", c: "event_id_conflict", d: "internal_error", e: "something_new", f: "event_too_large", g: "invalid_session_id" };
    const fake = new FakeIngest({ batch: true, itemStatus: (id) => forced[id] });
    const r = await new GatewaySink(target, fake.fetcher).deliver(["a", "b", "c", "d", "e", "f", "g"].map((x) => env(x)));
    expect(r.map((x) => [x.event_id, x.outcome, x.reason])).toEqual([
      ["a", "ack", "http_200"],
      ["b", "duplicate", "duplicate"],
      ["c", "reject", "http_422"],
      ["d", "retry", "batch_internal_error"],
      ["e", "retry", "batch_unknown_status"],
      ["f", "reject", "http_413"],
      ["g", "reject", "http_400"],
    ]);

    const partial = new FakeIngest({ batch: true, batchBody: () => JSON.stringify({ results: [{ index: 0, status: "accepted" }] }) });
    const r2 = await new GatewaySink(target, partial.fetcher).deliver([env("x"), env("y")]);
    expect(r2.map((x) => [x.outcome, x.reason])).toEqual([["ack", "http_200"], ["retry", "batch_missing_result"]]);
  });

  it("an item-level contract incompatibility pauses", async () => {
    const fake = new FakeIngest({ batch: true, itemStatus: (id) => (id === "b" ? "activity_contract_unsupported" : undefined) });
    const r = await new GatewaySink(target, fake.fetcher).deliver([env("a"), env("b"), env("c")]);
    expect(r[1]).toMatchObject({ outcome: "pause", reason: "incompatible_activity_contract" });
  });

  it("whole-request answers: 401 pauses once, 429 retries every record with Retry-After, junk 200 retries", async () => {
    const unauth = new FakeIngest({ batch: true, batchStatus: () => 401 });
    const r1 = await new GatewaySink(target, unauth.fetcher).deliver([env("a"), env("b")]);
    expect(r1).toEqual([{ event_id: "a", outcome: "pause", reason: "credential_rejected_401" }]);

    const limited = new FakeIngest({ batch: true, batchStatus: () => 429 });
    const wrapped: typeof limited.fetcher = async (u, i) => ({ ...(await limited.fetcher(u, i)), headers: { "retry-after": "7" } });
    const r2 = await new GatewaySink(target, wrapped).deliver([env("a"), env("b")]);
    expect(r2.map((x) => [x.outcome, x.retryAfterMs])).toEqual([["retry", 7000], ["retry", 7000]]);

    const junk = new FakeIngest({ batch: true, batchBody: () => "<html>oops</html>" });
    const r3 = await new GatewaySink(target, junk.fetcher).deliver([env("a")]);
    expect(r3).toEqual([{ event_id: "a", outcome: "retry", reason: "batch_unreadable_reply" }]);
  });

  it("a typed 409 on the batch request pauses on the contract", async () => {
    const fake = new FakeIngest({ batch: true, batchStatus: () => 409, batchBody: () => JSON.stringify({ code: "envelope_unsupported" }) });
    const r = await new GatewaySink(target, fake.fetcher).deliver([env("a"), env("b")]);
    expect(r).toEqual([{ event_id: "a", outcome: "pause", reason: "incompatible_envelope" }]);
  });

  it("a refused batch (400) is classified record by record on the single route", async () => {
    const fake = new FakeIngest({ batch: true, batchStatus: () => 400 });
    const r = await new GatewaySink(target, fake.fetcher).deliver([env("a"), env("b")]);
    expect(fake.posts.map((p) => p.event_id)).toEqual(["a", "b"]);
    expect(r.map((x) => x.outcome)).toEqual(["ack", "ack"]);
  });
});

describe("GatewaySink when a batch goes wrong as a whole", () => {
  it.each([201, 204, 302, 409, 410, 422])("a bare %i never settles the batch: each record is asked for on its own", async (status) => {
    const fake = new FakeIngest({ batch: true, batchStatus: () => status, scriptStatus: (i) => (i === 1 ? 500 : 200) });
    const r = await new GatewaySink(target, fake.fetcher).deliver([env("a"), env("b")]);
    expect(r.map((x) => [x.event_id, x.outcome])).toEqual([["a", "ack"], ["b", "retry"]]);
    expect(fake.posts.map((p) => p.event_id)).toEqual(["a"]);
  });

  /** Cuts off any request carrying more than `max` records, the way `how` says. */
  function cutting(fake: FakeIngest, max: () => number, how: "timeout" | "reset" | number) {
    const sizes: number[] = [];
    const fetcher: typeof fake.fetcher = async (url, init) => {
      const n = JSON.parse(init.body).events.length;
      sizes.push(n);
      if (n <= max()) return fake.fetcher(url, init);
      if (typeof how === "number") return { status: how, body: "<html>" };
      throw new Error(how === "timeout" ? "timeout" : "ECONNRESET");
    };
    return { sizes, fetcher };
  }

  it.each(["timeout", "reset", 408, 502, 504] as const)("a backlog drains through something that cuts off large requests (%s)", async (how) => {
    const fake = new FakeIngest({ batch: true });
    const { sizes, fetcher } = cutting(fake, () => 30, how);
    const outbox = new DurableOutbox(path.join(dir, "outbox"));
    for (const id of ids(400)) outbox.enqueue(item(id), 0);
    const worker = new DeliveryWorker({ outbox, sink: new GatewaySink(target, fetcher), rand: () => 0.5, stateFile: path.join(dir, "w.json") });
    for (let t = 0; t < 10 && worker.pendingCount() > 0; t++) await worker.pump(t * 60_000);
    expect(worker.pendingCount()).toBe(0);
    expect(worker.snapshot().quarantined).toBe(0);
    expect(fake.posts).toHaveLength(400);
    expect(sizes.length).toBeLessThan(40); // batches, not one request per record
  });

  it("an outage shrinks batches to one record at most, and they grow back to full once requests go through", async () => {
    let max = 0;
    const fake = new FakeIngest({ batch: true });
    const { sizes, fetcher } = cutting(fake, () => max, "reset");
    const sink = new GatewaySink(target, fetcher);
    for (let i = 0; i < 12; i++) {
      const r = await sink.deliver(ids(100).map((x) => env(x)));
      expect(r).toHaveLength(100);
      expect(r.every((x) => x.outcome === "retry" && x.reason === "network_error")).toBe(true);
    }
    expect(sizes).toHaveLength(12); // one failed request per call, not one per chunk
    expect(sizes[11]).toBe(1);
    max = 100;
    for (let i = 0; i < 4; i++) await sink.deliver(ids(100, `r${i}-`).map((x) => env(x)));
    sizes.length = 0;
    for (let i = 0; i < 12; i++) await sink.deliver(ids(100, `s${i}-`).map((x) => env(x)));
    expect(sizes[sizes.length - 1]).toBe(100);
  });
});

describe("GatewaySink on a gateway without the batch route", () => {
  it("404 falls back to one POST per record, stays single for the re-check window, then tries batch again", async () => {
    let now = 1_000_000;
    const fake = new FakeIngest();
    const sink = new GatewaySink(target, fake.fetcher, undefined, { now: () => now });
    const r = await sink.deliver([env("a"), env("b")]);
    expect(r.map((x) => x.outcome)).toEqual(["ack", "ack"]);
    expect(fake.batchMisses).toBe(1);
    expect(fake.posts.map((p) => p.event_id)).toEqual(["a", "b"]);

    await sink.deliver([env("c")]);
    expect(fake.batchMisses).toBe(1); // no second probe inside the window

    now += BATCH_RECHECK_MS;
    await sink.deliver([env("d")]);
    expect(fake.batchMisses).toBe(2);
    expect(fake.posts.map((p) => p.event_id)).toEqual(["a", "b", "c", "d"]);
  });

  it("413 (an older gateway's 12 KB body cap) also falls back", async () => {
    const fake = new FakeIngest({ batch: true, batchStatus: () => 413 });
    const r = await new GatewaySink(target, fake.fetcher).deliver([env("a")]);
    expect(r.map((x) => x.outcome)).toEqual(["ack"]);
    expect(fake.posts.map((p) => p.event_id)).toEqual(["a"]);
  });
});

describe("chunkForBatch", () => {
  it("cuts by count and by serialized size; an oversized record goes alone", () => {
    expect(chunkForBatch(ids(205).map((x) => env(x))).map((c) => c.length)).toEqual([100, 100, 5]);
    const big = ids(10).map((x) => env(x, 3000)); // ~3 KB each
    expect(chunkForBatch(big, 100, 10_000).map((c) => c.length)).toEqual([3, 3, 3, 1]);
    expect(chunkForBatch([env("huge", 50_000), env("s")], 100, 10_000).map((c) => c.length)).toEqual([1, 1]);
  });
});

describe("DeliveryWorker through the batching sink", () => {
  it("drains 250 queued records in three requests", async () => {
    const fake = new FakeIngest({ batch: true });
    const outbox = new DurableOutbox(path.join(dir, "outbox"));
    for (const id of ids(250)) outbox.enqueue(item(id), 0);
    const worker = new DeliveryWorker({ outbox, sink: new GatewaySink(target, fake.fetcher), rand: () => 0.5, stateFile: path.join(dir, "w.json") });
    await worker.pump(1000);
    expect(fake.batches).toHaveLength(3);
    expect(worker.snapshot().delivered).toBe(250);
    expect(worker.pendingCount()).toBe(0);
  });
});
