// Finality unit: assistant_response routing, intentional-zero-output suppression, and
// the intrinsic-identity late-record contract — within-life single-count + replay idempotence only.
// (lateRecords is a current-daemon observation; restart stability belongs to the semantic response
// correlation, proven in finality-late-correlation.test.ts.)
import { describe, expect, it } from "vitest";
import { FinalityEngine, DEFAULT_SETTLEMENT_MS } from "../src";
import type { JournalRecord } from "../src";

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
let seq = 0;
function jr(kind: "hook" | "otlp-logs", obj: unknown, atMs: number, offset?: number, segment = 0): JournalRecord {
  return {
    header: { v: 1, capture_id: `n.${seq++}`, kind, original_bytes: 0, truncated: false, at_ms: atMs },
    payload: Buffer.from(JSON.stringify(obj)),
    offset: offset ?? seq * 100,
    segment,
  };
}
function otlpLog(eventName: string, attrs: Record<string, unknown>) {
  return { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
}

describe("assistant_response routing (non-terminal join by request_id)", () => {
  it("a correlated response joins its api_request bucket and is consumed as one llm.request (no gap, no duplicate)", () => {
    const eng = new FinalityEngine({ settlementMs: 1000, abandonmentMs: 60000 });
    eng.addJournalRecord(jr("otlp-logs", otlpLog("api_request", { request_id: "r1", model: "m" }), 1000));
    eng.addJournalRecord(jr("otlp-logs", otlpLog("assistant_response", { request_id: "r1" }), 1100)); // non-terminal, same bucket
    const out = eng.tick(3000); // past settlement
    const llm = out.filter((i) => (i.activity as any).activity_type === "llm.request");
    const gaps = out.filter((i) => (i.activity as any).activity_type === "capture.gap");
    expect(llm).toHaveLength(1);
    expect(gaps).toHaveLength(0); // the response never becomes a capture.gap
    expect(out).toHaveLength(1); // exactly one activity from the joined bucket
  });

  it("a response with no request_id gets its own bucket and never collapses into a shared llm bucket", () => {
    const eng = new FinalityEngine({ settlementMs: 1000, abandonmentMs: 60000 });
    eng.addJournalRecord(jr("otlp-logs", otlpLog("api_request", { request_id: "r1", model: "m" }), 1000));
    eng.addJournalRecord(jr("otlp-logs", otlpLog("assistant_response", {}), 1100)); // no request_id → own bucket
    const out = eng.tick(3000);
    const llm = out.filter((i) => (i.activity as any).activity_type === "llm.request");
    expect(llm).toHaveLength(1); // the api_request still produces exactly one llm.request
    // the id-less response settles to its own visible unsupported envelope (not merged, not lost)
    const gaps = out.filter((i) => (i.activity as any).activity_type === "capture.gap");
    expect(gaps.length).toBeGreaterThanOrEqual(1);
  });
});

describe("intentional-zero-output suppression (reconcileOpen)", () => {
  it("meta and mcp_server_connection buckets are not open/zero-output alarms", () => {
    const eng = new FinalityEngine({ settlementMs: 1000, abandonmentMs: 60000 });
    eng.addJournalRecord(jr("otlp-logs", otlpLog("hook_registered", {}), 1000));
    eng.addJournalRecord(jr("otlp-logs", otlpLog("hook_execution_start", {}), 1010));
    eng.addJournalRecord(jr("otlp-logs", otlpLog("mcp_server_connection", { status: "connected" }), 1020));
    const recon = eng.reconcileOpen(new Set<string>());
    expect(recon.open).toBe(0);
    expect(recon.zeroOutput).toBe(0);
  });

  it("client housekeeping events settle to nothing: no capture.gap, no zero-output alarm", () => {
    const eng = new FinalityEngine({ settlementMs: 1000, abandonmentMs: 60000 });
    for (let i = 0; i < 5; i++) eng.addJournalRecord(jr("otlp-logs", otlpLog("plugin_loaded", { "plugin.scope": "user" }), 1000 + i));
    eng.addJournalRecord(jr("otlp-logs", otlpLog("managed_settings_resolved", {}), 1010));
    eng.addJournalRecord(jr("otlp-logs", otlpLog("retention_sweep", { result: "ok" }), 1020));
    const out = eng.tick(3000);
    expect(out.filter((i) => (i.activity as any).activity_type === "capture.gap")).toHaveLength(0);
    expect(out).toHaveLength(0);
    const recon = eng.reconcileOpen(new Set<string>());
    expect(recon.open).toBe(0);
    expect(recon.zeroOutput).toBe(0);
  });

  it("an unmapped behavioral event still settles to a visible capture.gap", () => {
    const eng = new FinalityEngine({ settlementMs: 1000, abandonmentMs: 60000 });
    eng.addJournalRecord(jr("otlp-logs", otlpLog("api_error", { status_code: "529" }), 1000));
    const out = eng.tick(3000);
    expect(out.filter((i) => (i.activity as any).activity_type === "capture.gap")).toHaveLength(1);
  });
});

describe("intrinsic-identity late records — within-life single-count + replay idempotence", () => {
  // Build a finalized tool bucket, then feed late records for it.
  function withFinalizedTool(eng: FinalityEngine, seg: number) {
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: {}, cwd: "/w" }, 1000, 100, seg));
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: {}, duration_ms: 3, cwd: "/w" }, 1100, 200, seg));
    eng.tick(3000); // finalize
  }

  it("a late record counts once, and re-feeding it (replay) does not double-count", () => {
    const eng = new FinalityEngine({ settlementMs: 1000, abandonmentMs: 60000 });
    withFinalizedTool(eng, 0);
    const late = jr("hook", { session_id: S, hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: {}, duration_ms: 9, cwd: "/w" }, 5000, 300, 1);
    eng.addJournalRecord(late);
    expect(eng.metrics().lateRecords).toBe(1);
    eng.addJournalRecord(late); // exact replay of the same journal record
    expect(eng.metrics().lateRecords).toBe(1); // intrinsic identity → idempotent
  });

  // The GC + restart + offset-shift proof, and the semantic late-response classification
  // (auxiliary_joined / ambiguous / incomplete / uncheckable), run through the real journal reader
  // and CaptureService.rebuild() in test/finality-late-correlation.test.ts.
});

// Claude Code batches OTel logs (5 s by default), so a tool's otel half can trail its
// PostToolUse hook by several seconds. Seen in a real 2.1.337 session: 3806, 4222 and 4936 ms,
// all lost under the old 3 s window. And the last batch is flushed on exit, after SessionEnd.
describe("late otel within the settlement window joins the tool call", () => {
  const tool = (eng: FinalityEngine, id: string, at: number) => {
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PreToolUse", tool_name: "Write", tool_use_id: id, tool_input: {}, cwd: "/w" }, at));
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PostToolUse", tool_name: "Write", tool_use_id: id, tool_input: {}, duration_ms: 3, cwd: "/w" }, at + 10));
  };
  const otelHalf = (eng: FinalityEngine, id: string, at: number) => {
    eng.addJournalRecord(jr("otlp-logs", otlpLog("tool_decision", { tool_use_id: id, tool_name: "Write", decision: "accept", source: "config" }), at));
    eng.addJournalRecord(jr("otlp-logs", otlpLog("tool_result", { tool_use_id: id, tool_name: "Write", success: "true", duration_ms: "3" }), at + 1));
  };
  const toolRows = (out: { activity: unknown }[]) => out.map((i) => i.activity as any).filter((a) => a.activity_type === "tool.call");

  it("the default window outlasts Claude Code's 5 s export interval", () => {
    expect(DEFAULT_SETTLEMENT_MS).toBeGreaterThan(5000);
  });

  it("otel arriving 4936 ms after the hook is merged, not dropped as late", () => {
    const eng = new FinalityEngine({ settlementMs: DEFAULT_SETTLEMENT_MS, abandonmentMs: 60000 });
    tool(eng, "w1", 1000);
    expect(eng.tick(1010 + 4900)).toHaveLength(0); // still settling
    otelHalf(eng, "w1", 1010 + 4936);
    const rows = toolRows(eng.tick(1010 + DEFAULT_SETTLEMENT_MS + 1));
    expect(rows).toHaveLength(1);
    expect(rows[0].provenance).toMatchObject({ hook: true, otel: true });
    expect(eng.metrics().lateRecords).toBe(0);
  });

  it("otel flushed after SessionEnd still joins the session's last tool call", () => {
    const eng = new FinalityEngine({ settlementMs: DEFAULT_SETTLEMENT_MS, abandonmentMs: 60000 });
    tool(eng, "w2", 1000);
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "SessionEnd", reason: "other" }, 1100));
    expect(eng.tick(1200)).toHaveLength(0); // the close waits out the grace
    otelHalf(eng, "w2", 1100 + 3000);
    const rows = toolRows(eng.tick(1100 + DEFAULT_SETTLEMENT_MS + 1));
    expect(rows).toHaveLength(1);
    expect(rows[0].provenance).toMatchObject({ hook: true, otel: true });
    expect(eng.metrics().lateRecords).toBe(0);
  });
});
