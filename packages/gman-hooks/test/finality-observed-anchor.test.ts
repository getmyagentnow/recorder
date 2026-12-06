// RC-B: the journal frame's receive time (jr.header.at_ms) is threaded into finality re-normalization
// as observed_at_ms, so hook-derived activities (hook-only tool.call, session/subagent lifecycle) anchor
// by observed time instead of falling to the unanchored tail. occurred_at is never set from it (that comes
// only from OTel time_unix_nano), so no occurrence time is invented and hook-only rows stay degraded.
import { describe, expect, it } from "vitest";
import { FinalityEngine } from "../src";
import type { JournalRecord } from "../src";

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const cfg = { settlementMs: 1000, abandonmentMs: 60000 };
const T = 1_700_000_000_000; // fixed frame receive time
const iso = (ms: number) => new Date(ms).toISOString();

// One hook journal frame. Crucially, the payload has no recv_ms — so received_at_ms must come from the
// frame header via meta.observed_at_ms (the RC-B path).
function hookFrame(obj: Record<string, unknown>, atMs: number, offset: number): JournalRecord {
  return { header: { v: 1, capture_id: `c${offset}`, kind: "hook", original_bytes: 0, truncated: false, at_ms: atMs }, payload: Buffer.from(JSON.stringify({ session_id: S, ...obj })), offset, segment: 0 };
}
// One OTLP-logs journal frame carrying tool events; each log record can carry a provider event time
// (timeUnixNano) distinct from the frame receive time (header.at_ms).
function otlpRec(eventName: string, attrs: Record<string, unknown>, timeUnixNano?: string) {
  return { ...(timeUnixNano ? { timeUnixNano } : {}), attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) };
}
function otlpFrame(logRecords: unknown[], atMs: number, offset: number): JournalRecord {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords }] }] };
  return { header: { v: 1, capture_id: `o${offset}`, kind: "otlp-logs", original_bytes: 0, truncated: false, at_ms: atMs }, payload: Buffer.from(JSON.stringify(body)), offset, segment: 0 };
}
const A = (i: any) => i.activity as any;
const typeOf = (i: any) => A(i).activity_type as string;

describe("RC-B: hook-derived activities anchor by observed_at (receive time), never occurred_at", () => {
  it("hook-only tool.call: observed_at = frame receive time, occurred_at null, still orphan/degraded", () => {
    const eng = new FinalityEngine(cfg);
    eng.addJournalRecord(hookFrame({ hook_event_name: "PreToolUse", tool_name: "WebFetch", tool_use_id: "t1", tool_input: {}, cwd: "/w" }, T, 100));
    eng.addJournalRecord(hookFrame({ hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_use_id: "t1", tool_input: {}, duration_ms: 5, cwd: "/w" }, T + 50, 200));
    const tc = eng.tick(T + 5000).find((i) => typeOf(i) === "tool.call");
    expect(tc).toBeDefined();
    expect(A(tc).occurred_at).toBeNull();          // no OTel half → no occurrence time invented
    expect(A(tc).observed_at).toBe(iso(T));        // anchored by the PreToolUse frame receive time
    expect(A(tc).provenance.otel).toBe(false);     // still single-source
    expect(A(tc).provenance.hook).toBe(true);
    expect(A(tc).provenance.orphan_reason).toBe("hook_only"); // and still visibly degraded/orphan
  });

  it("session.start (lifecycle) anchors by observed_at, occurred_at null", () => {
    const eng = new FinalityEngine(cfg);
    eng.addJournalRecord(hookFrame({ hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, T, 300));
    const ss = eng.tick(T + 5000).find((i) => typeOf(i) === "session.start");
    expect(ss).toBeDefined();
    expect(A(ss).occurred_at).toBeNull();
    expect(A(ss).observed_at).toBe(iso(T));
  });

  it("subagent lifecycle (SubagentStart) anchors by observed_at, occurred_at null", () => {
    const eng = new FinalityEngine(cfg);
    eng.addJournalRecord(hookFrame({ hook_event_name: "SubagentStart", agent_id: "ag-1", agent_type: "explorer", cwd: "/w" }, T, 350));
    const sa = eng.tick(T + 5000).find((i) => typeOf(i) === "subagent.lifecycle");
    expect(sa).toBeDefined();
    expect(A(sa).occurred_at).toBeNull();      // hook-only → no invented occurrence time
    expect(A(sa).observed_at).toBe(iso(T));    // anchored by the frame receive time
  });

  it("joined hook + OTel tool: occurred_at = provider event time, observed_at = GMAN receive time, no orphan, one activity", () => {
    const EVENT_MS = 1_699_999_999_000;              // provider event time (distinct from receive time T)
    const EVENT_NANO = String(EVENT_MS) + "000000";  // ms → ns
    const eng = new FinalityEngine(cfg);
    // hook half (receive time T) + OTel half (provider time EVENT_NANO) for the same tool_use_id, both
    // before finalization so they join.
    eng.addJournalRecord(hookFrame({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "j1", tool_input: {}, cwd: "/w" }, T, 600));
    eng.addJournalRecord(hookFrame({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "j1", tool_input: {}, duration_ms: 4, cwd: "/w" }, T + 40, 610));
    eng.addJournalRecord(otlpFrame([
      otlpRec("tool_decision", { tool_use_id: "j1", tool_name: "Bash", decision: "accept", source: "config" }, EVENT_NANO),
      otlpRec("tool_result", { tool_use_id: "j1", tool_name: "Bash", success: "true" }, EVENT_NANO),
    ], T + 20, 620));
    const tools = eng.tick(T + 5000).filter((i) => typeOf(i) === "tool.call");
    expect(tools).toHaveLength(1);                         // exactly one activity (two halves, one join)
    const a = A(tools[0]);
    expect(a.occurred_at).toBe(iso(EVENT_MS));             // provider event time (from OTel time_unix_nano)
    expect(a.observed_at).toBe(iso(T));                    // GMAN receive time (from the hook frame)
    expect(a.occurred_at).not.toBe(a.observed_at);         // the two times are genuinely distinct
    expect(a.provenance.otel).toBe(true);
    expect(a.provenance.hook).toBe(true);
    expect(a.provenance.orphan_reason).toBeUndefined();    // both halves present → not an orphan
  });

  it("before-vs-AFTER guard: with distinct Pre receive time, observed_at follows the Pre frame", () => {
    const eng = new FinalityEngine(cfg);
    const pre = T + 123;
    eng.addJournalRecord(hookFrame({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t2", tool_input: {}, cwd: "/w" }, pre, 400));
    eng.addJournalRecord(hookFrame({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t2", tool_input: {}, duration_ms: 3, cwd: "/w" }, pre + 900, 500));
    const tc = eng.tick(pre + 5000).find((i) => typeOf(i) === "tool.call");
    expect(A(tc).observed_at).toBe(iso(pre)); // observed = PreToolUse frame receive time, not Post
  });
});

describe("RC-B: replay stability + privacy", () => {
  const frames = () => [
    hookFrame({ hook_event_name: "PreToolUse", tool_name: "WebFetch", tool_use_id: "t1", tool_input: { url: "x" }, cwd: "/secret/path" }, T, 100),
    hookFrame({ hook_event_name: "PostToolUse", tool_name: "WebFetch", tool_use_id: "t1", tool_input: { url: "x" }, duration_ms: 5, cwd: "/secret/path" }, T + 50, 200),
  ];
  const observedOf = () => {
    const e = new FinalityEngine(cfg);
    frames().forEach((f) => e.addJournalRecord(f));
    return A(e.tick(T + 5000).find((i) => typeOf(i) === "tool.call")).observed_at;
  };

  it("observed_at is deterministic across independent replays", () => {
    expect(observedOf()).toBe(observedOf());
    expect(observedOf()).toBe(iso(T));
  });

  it("re-adding the same frames before finalization does not shift observed_at", () => {
    const e = new FinalityEngine(cfg);
    frames().forEach((f) => e.addJournalRecord(f));
    frames().forEach((f) => e.addJournalRecord(f)); // exact replay
    const tc = e.tick(T + 5000).filter((i) => typeOf(i) === "tool.call");
    expect(tc).toHaveLength(1);
    expect(A(tc[0]).observed_at).toBe(iso(T));
  });

  it("observed_at is a bounded frame timestamp, and no raw content (cwd/tool_input) leaks into the activity", () => {
    const e = new FinalityEngine(cfg);
    frames().forEach((f) => e.addJournalRecord(f));
    const tc = e.tick(T + 5000).find((i) => typeOf(i) === "tool.call");
    // observed_at is exactly the frame time (metadata), not derived from any payload content.
    expect(A(tc).observed_at).toBe(iso(T));
    const blob = JSON.stringify(A(tc));
    expect(blob).not.toContain("/secret/path"); // cwd never surfaces
    expect(blob).not.toMatch(/"url"\s*:\s*"x"/); // tool_input content never surfaces
  });
});
