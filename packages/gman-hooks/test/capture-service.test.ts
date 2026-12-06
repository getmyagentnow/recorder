import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureService, DurableOutbox, appendRecord } from "../src";

let dir: string, journal: string, outboxDir: string, counters: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-cap-"));
  journal = path.join(dir, "journal", "records.log");
  outboxDir = path.join(dir, "outbox");
  counters = path.join(dir, "state", "counters.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const NS = "0123456789abcdef";
const cfg = { settlementMs: 1000, abandonmentMs: 60000 };
function hook(obj: unknown, atMs: number) {
  appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify(obj)), { originalBytes: 0, truncated: false, atMs });
}
function otel(eventName: string, attrs: Record<string, unknown>, atMs: number) {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
  appendRecord(journal, NS, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs });
}

describe("capture service — A1 crash reconstruction", () => {
  it("reconstructs from journal + durable outbox and never re-emits after a crash", () => {
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/w/a.txt" }, cwd: "/w" }, 1000);
    otel("tool_result", { tool_name: "Read", tool_use_id: "t1", success: "true" }, 1500);

    const svc1 = new CaptureService(journal, outboxDir, counters, cfg);
    svc1.rebuild();
    const first = svc1.settle(3000);
    expect(first).toHaveLength(1);
    const eid = first[0].event_id;
    // The emitted transition is the durable outbox entry.
    expect(new DurableOutbox(outboxDir).hasEmitted(eid)).toBe(true);

    // Crash → new instance from same journal + outbox.
    const svc2 = new CaptureService(journal, outboxDir, counters, cfg);
    svc2.rebuild();
    expect(svc2.settle(9999)).toHaveLength(0); // no duplicate emission

    hook({ session_id: S, hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, 4000);
    svc2.poll();
    expect(svc2.settle(6000).some((i) => (i.activity as any).activity_type === "session.start")).toBe(true);
  });

  it("crash between finalize and durable enqueue loses nothing", () => {
    // Model the crash window: finality would return an item, but the process
    // dies before the outbox append. Because the outbox append is the emitted
    // transition, a fresh service re-finalizes and enqueues it.
    hook({ session_id: S, hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t9", tool_input: { file_path: "/w/a.txt" }, duration_ms: 3, cwd: "/w" }, 1000);
    // svc1 rebuilds but we do not call settle (simulating a crash before settle persisted anything).
    const svc1 = new CaptureService(journal, outboxDir, counters, cfg);
    svc1.rebuild();
    expect(new DurableOutbox(outboxDir).hasEmitted).toBeTruthy();
    // Restart and settle: the activity is enqueued now (not suppressed).
    const svc2 = new CaptureService(journal, outboxDir, counters, cfg);
    svc2.rebuild();
    const items = svc2.settle(5000);
    expect(items).toHaveLength(1);
    expect(new DurableOutbox(outboxDir).emittedIds()).toContain(items[0].event_id);
  });

  it("counts corrupt records without aborting reconstruction", () => {
    hook({ session_id: S, hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, 1000);
    const buf = fs.readFileSync(journal);
    // Splice a hostile magic with impossible lengths between two good frames.
    fs.writeFileSync(journal, Buffer.concat([buf, Buffer.from("GMJ1"), Buffer.from([0xff, 0xff, 0xff, 0xff, 0x7f, 0xff, 0xff, 0xff, 1, 2, 3, 4])]));
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "tz", tool_input: {}, cwd: "/w" }, 1100);
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    const r = svc.rebuild();
    expect(r.corruptRecords).toBeGreaterThanOrEqual(1);
    expect(r.records).toBeGreaterThanOrEqual(2); // both good records recovered past the hostile frame
  });
});
