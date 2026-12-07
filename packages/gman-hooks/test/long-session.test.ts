// Long-running-session correctness + L4 parallel-writer concurrency.
// Virtual time (injected `at_ms`) simulates hours/days without real waiting.

import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureService, appendRecord, gcJournalSegments, listSegments, readJournal, DEFAULT_LIMITS } from "../src";

let dir: string, journal: string, outboxDir: string, counters: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-long-"));
  journal = path.join(dir, "journal", "records.log");
  outboxDir = path.join(dir, "outbox");
  counters = path.join(dir, "state", "counters.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const NS = "0123456789abcdef";
const HOUR = 60 * 60 * 1000;
// Realistic production-ish config: settle in 3s, abandon after 48h.
const cfg = { settlementMs: 3000, abandonmentMs: 48 * HOUR };

function hook(obj: unknown, atMs: number, opts: any = {}) {
  return appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify(obj)), { originalBytes: 0, truncated: false, atMs, ...opts });
}
function otel(eventName: string, attrs: Record<string, unknown>, atMs: number) {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
  return appendRecord(journal, NS, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs });
}

describe("long-running actions preserve eventual terminal truth", () => {
  it("a 2-hour tool is not closed at 60s and emits success when the real result arrives", () => {
    const t0 = 1_000_000_000_000;
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "long build" }, cwd: "/w" }, t0);

    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    // 61 seconds later — must not finalize (old bug emitted unknown here).
    expect(svc.settle(t0 + 61_000)).toHaveLength(0);
    expect(svc.metrics().running).toBe(1);
    // 90 minutes later — still open.
    expect(svc.settle(t0 + 90 * 60_000)).toHaveLength(0);

    // The genuine success arrives 2 hours later.
    otel("tool_result", { tool_name: "Bash", tool_use_id: "t1", success: "true", duration_ms: "7200000" }, t0 + 2 * HOUR);
    svc.poll();
    const out = svc.settle(t0 + 2 * HOUR + 3001); // after settlement window
    expect(out).toHaveLength(1);
    expect((out[0].activity as any).activity_type).toBe("tool.call");
    expect((out[0].activity as any).execution_status).toBe("success");
  });

  it("a genuinely abandoned tool finalizes as orphan only after the abandonment window", () => {
    const t0 = 2_000_000_000_000;
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t2", tool_input: {}, cwd: "/w" }, t0);
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    expect(svc.settle(t0 + 47 * HOUR)).toHaveLength(0); // still within window
    const out = svc.settle(t0 + 49 * HOUR); // past 48h
    expect(out).toHaveLength(1);
    expect((out[0].activity as any).execution_status).toBe("unknown");
    expect(svc.metrics().abandoned).toBe(1);
  });

  it("session close finalizes a long-open tool immediately (no waiting for abandonment)", () => {
    const t0 = 3_000_000_000_000;
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t3", tool_input: {}, cwd: "/w" }, t0);
    hook({ session_id: S, hook_event_name: "SessionEnd", reason: "clear" }, t0 + 10 * HOUR);
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    // Closeable one settlement window after SessionEnd (Claude Code flushes its last
    // telemetry batch on exit), never the 48h abandonment wait.
    expect(svc.settle(t0 + 10 * HOUR + 1)).toHaveLength(0);
    const out = svc.settle(t0 + 10 * HOUR + cfg.settlementMs);
    expect(out).toHaveLength(1); // closed → finalize (orphan)
  });
});

describe("journal GC does not delete segments a long-open activity needs", () => {
  it("PreToolUse in an old sealed segment survives >24h until completion; result contains both sides", () => {
    // Tiny segments so the Pre lands in segment 0 and later records roll over.
    const t0 = 4_000_000_000_000;
    const smallSeg = { maxSegmentBytes: 300 };
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t4", tool_input: { command: "x" }, cwd: "/w" }, t0, smallSeg);
    // Fill later segments with unrelated (already-terminal) session starts to roll over.
    for (let i = 0; i < 6; i++) hook({ session_id: `other-${i}`, hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, t0 + i, smallSeg);
    expect(listSegments(journal).length).toBeGreaterThan(1);

    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    svc.settle(t0 + 25 * HOUR); // 25h later — the tool is still open

    // Simulate GC 25h later: segment mtimes are "old", but the open bucket in
    // segment 0 must protect it.
    const minSafe = Math.min(svc.consumedSegment(), svc.minOpenSegment());
    expect(svc.minOpenSegment()).toBe(0); // the open tool pins segment 0
    const gc = gcJournalSegments(journal, { maxAgeMs: 24 * HOUR, now: () => t0 + 25 * HOUR, minSafeSegment: minSafe });
    expect(gc.removedSegments).toBe(0); // nothing removed — segment 0 is pinned

    // Completion arrives >24h later; the Pre is still on disk → success with both sides.
    otel("tool_result", { tool_name: "Bash", tool_use_id: "t4", success: "true" }, t0 + 26 * HOUR);
    otel("tool_decision", { tool_name: "Bash", tool_use_id: "t4", decision: "accept", source: "config" }, t0 + 26 * HOUR);
    svc.poll();
    const out = svc.settle(t0 + 26 * HOUR + 3001);
    const call = out.find((i) => (i.activity as any).activity_type === "tool.call")!;
    expect(call).toBeDefined();
    expect((call.activity as any).execution_status).toBe("success");
    expect((call.activity as any).tool.decision.decision).toBe("accept"); // both sides present
  });
});

describe("parallel hook writers recover every accepted record", () => {
  it("many concurrent hook processes crossing the segment limit lose no accepted frame", () => {
    // Spawn N node processes that each append a framed record via the built lib.
    const N = 24;
    const writer = path.join(dir, "writer.js");
    fs.writeFileSync(
      writer,
      `const { appendRecordSafe } = require(${JSON.stringify(path.join(__dirname, "..", "dist", "index.js"))});
       const journal = process.argv[2], id = process.argv[3];
       (async () => {
         // Serialized append (journal lock) + small segments to force rotation under contention.
         const r = await appendRecordSafe(journal, "0123456789abcdef", "hook",
           Buffer.from(JSON.stringify({ session_id: "s", hook_event_name: "SessionStart", source: "startup", n: id })),
           { originalBytes: 1, truncated: false, atMs: Date.now(), maxSegmentBytes: 400 });
         process.stdout.write(r.rejected ? "REJECTED" : r.capture_id);
       })();`
    );
    const ids = new Set<string>();
    const procs = Array.from({ length: N }, (_, i) =>
      spawnSync("node", [writer, journal, String(i)], { encoding: "utf8" })
    );
    for (const p of procs) {
      expect(p.status).toBe(0);
      if (p.stdout && p.stdout.trim() !== "REJECTED") ids.add(p.stdout.trim());
    }
    expect(ids.size).toBe(N); // all accepted, unique ids

    // Every accepted opaque id is recovered exactly once across all segments.
    const recovered = readJournal(journal).records.map((r) => r.header.capture_id);
    const recoveredSet = new Set(recovered);
    expect(recovered.length).toBe(recoveredSet.size); // no duplicates / torn frames
    for (const id of ids) expect(recoveredSet.has(id)).toBe(true); // none lost
    expect(listSegments(journal).length).toBeGreaterThan(1); // rotation actually happened
  }, 20000);
});
