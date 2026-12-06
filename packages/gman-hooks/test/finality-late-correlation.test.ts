// Late-response semantic correlation through the real journal reader + CaptureService.rebuild().
// Each case writes genuine framed segments, retires earlier ones with gcJournalSegments(), and
// rebuilds a fresh service (a restart) so jr.offset is actually re-derived from 0. The response's
// intrinsic identity and its disposition/quality must stay stable across the offset shift, and a
// truncated request must resolve to `uncheckable` (never `incomplete`).
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureService, appendRecord, gcJournalSegments } from "../src";

let dir: string, journal: string, outboxDir: string, counters: string, seq = 0;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-latecorr-"));
  journal = path.join(dir, "journal", "records.log");
  outboxDir = path.join(dir, "outbox");
  counters = path.join(dir, "state", "counters.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const NS = "0123456789abcdef";
const cfg = { settlementMs: 1000, abandonmentMs: 60000 };
const ONE_PER_SEGMENT = { maxSegmentBytes: 1 }; // frame > 1 → every record after the first rotates

// Write one OTLP-log record; with ONE_PER_SEGMENT the Nth call lands in segment N.
function otel(eventName: string, attrs: Record<string, unknown>, atMs = 1000 + seq++) {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
  appendRecord(journal, NS, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs, ...ONE_PER_SEGMENT });
}
// Retire every sealed segment below `minSafeSegment` (mtimes forced old via a far-future clock).
function gcBelow(minSafeSegment: number) {
  return gcJournalSegments(journal, { maxAgeMs: 1, now: () => 9e15, minSafeSegment });
}
function freshRebuild() {
  const svc = new CaptureService(journal, outboxDir, counters, cfg);
  const r = svc.rebuild();
  return { svc, ...r };
}

describe("genuinely-late response: live lateRecords vs restart, and semantic stability", () => {
  it("request finalized+enqueued first, response polled after → live lateRecords=1; restart keeps the semantic outcome (late is per-life)", () => {
    otel("api_request", { request_id: "r1", model: "m" }, 1000); // seg 0

    // Live: finalize + durably enqueue the llm.request before the response exists.
    const live = new CaptureService(journal, outboxDir, counters, cfg);
    live.rebuild();
    const emitted = live.settle(3000);
    expect(emitted.some((i) => (i.activity as any).activity_type === "llm.request")).toBe(true);
    expect(live.metrics().lateRecords).toBe(0); // nothing late yet

    otel("assistant_response", { request_id: "r1" }, 4000); // seg 1: arrives AFTER finalization
    live.poll();
    expect(live.metrics().lateRecords).toBe(1); // genuinely observed late this life
    expect(live.metrics().responseCorrelation.auxiliary_joined).toBe(1);

    // Restart over the same journal + outbox: request and response replay together into one fresh,
    // unfinalized bucket, so no arrival is observed late. lateRecords is a per-life signal by design;
    // the restart-stable guarantee is the semantic correlation, which is identical.
    const restart = new CaptureService(journal, outboxDir, counters, cfg);
    restart.rebuild();
    expect(restart.metrics().responseCorrelation.auxiliary_joined).toBe(1); // identical semantic outcome
    expect(restart.metrics().lateRecords).toBe(0); // live-only; not claimed restart-invariant
  });

  it("with an earlier segment removed (offsets genuinely shift), the late response's semantic outcome is still auxiliary_joined", () => {
    otel("hook_registered", {}, 900);                            // seg 0: filler (GC'd)
    otel("api_request", { request_id: "r7", model: "m" }, 1000); // seg 1

    const live = new CaptureService(journal, outboxDir, counters, cfg);
    live.rebuild();
    live.settle(3000); // finalize the request
    otel("assistant_response", { request_id: "r7" }, 4000);      // seg 2: late this life
    live.poll();
    expect(live.metrics().lateRecords).toBe(1);
    expect(live.metrics().responseCorrelation.auxiliary_joined).toBe(1);

    const gc = gcBelow(1); // retire seg 0 → offsets shift on the next rebuild
    expect(gc.removedSegments).toBe(1);

    const restart = new CaptureService(journal, outboxDir, counters, cfg);
    restart.rebuild();
    const rc = restart.metrics().responseCorrelation;
    expect(rc.auxiliary_joined).toBe(1); // request (seg 1) still retained → stable across the offset shift
    expect(rc.uncheckable + rc.incomplete + rc.ambiguous).toBe(0);
  });
});

describe("truncated request → uncheckable (boundary established before replay)", () => {
  it("a retained response whose api_request segment was GC'd resolves to uncheckable, not incomplete", () => {
    otel("api_request", { request_id: "r2", model: "m" }); // seg 0 (will be GC'd)
    otel("assistant_response", { request_id: "r2" });       // seg 1 (active, retained)

    const gc = gcBelow(1); // retire seg 0 → the request evidence is gone
    expect(gc.removedSegments).toBe(1);
    expect(gc.lowestRetainedSegment).toBe(1);

    const { svc } = freshRebuild();
    const rc = svc.metrics().responseCorrelation;
    expect(rc.uncheckable).toBe(1);   // truncation is known (boundary was set before replay)
    expect(rc.incomplete).toBe(0);    // must not be mistaken for proven-complete-and-missing
    expect(rc.auxiliary_joined).toBe(0);
  });
});

describe("complete-history and ambiguous cases (no truncation)", () => {
  it("a missing request with complete retained history (boundary at origin) is incomplete", () => {
    otel("assistant_response", { request_id: "r4" }); // seg 0; no api_request ever written
    const { svc } = freshRebuild();
    const rc = svc.metrics().responseCorrelation;
    expect(rc.incomplete).toBe(1);  // origin retained → absence is proven, not unknowable
    expect(rc.uncheckable).toBe(0);
  });

  it("two retained api_requests for one request_id make the response ambiguous", () => {
    otel("api_request", { request_id: "r3", model: "m" }); // seg 0
    otel("api_request", { request_id: "r3", model: "m" }); // seg 1 (a genuine duplicate request id)
    otel("assistant_response", { request_id: "r3" });       // seg 2
    const { svc } = freshRebuild();
    expect(svc.metrics().responseCorrelation.ambiguous).toBe(1);
  });
});

describe("live-after-GC via the service boundary, and restart determinism", () => {
  it("service.setRetainedSegmentBoundary flips a matched response to uncheckable, matching a restart", () => {
    otel("api_request", { request_id: "r5", model: "m" }); // seg 0
    otel("assistant_response", { request_id: "r5" });       // seg 1

    const { svc } = freshRebuild();
    expect(svc.metrics().responseCorrelation.auxiliary_joined).toBe(1);

    // Live GC: the orchestrator forwards the new boundary through the service (not the engine directly).
    svc.setRetainedSegmentBoundary(1); // seg 0 (the request) retired
    const live = svc.metrics().responseCorrelation;
    expect(live.uncheckable).toBe(1);
    expect(live.auxiliary_joined).toBe(0);

    // A fresh restart over the same GC'd journal must classify identically (re-derived, not cached).
    gcBelow(1);
    const restart = freshRebuild();
    expect(restart.svc.metrics().responseCorrelation).toEqual(live);
  });

  it("rebuilding the same journal twice is deterministic (replay idempotence)", () => {
    otel("api_request", { request_id: "r6", model: "m" });
    otel("assistant_response", { request_id: "r6" });
    const a = freshRebuild().svc.metrics().responseCorrelation;
    const b = freshRebuild().svc.metrics().responseCorrelation;
    expect(a).toEqual(b);
    expect(a.auxiliary_joined).toBe(1);
  });
});
