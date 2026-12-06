import { describe, expect, it } from "vitest";
import { FinalityEngine } from "../src";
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
  return {
    resourceLogs: [
      { scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] },
    ],
  };
}

describe("finality engine", () => {
  it("waits the settlement window, then emits one finalized tool.call joining hook+otel", () => {
    const eng = new FinalityEngine({ settlementMs: 2000, abandonmentMs: 60000 });
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/w/a.txt" }, cwd: "/w" }, 1000));
    // terminal arrives at 1500 (OTel result)
    eng.addJournalRecord(jr("otlp-logs", otlpLog("tool_result", { tool_name: "Read", tool_use_id: "t1", success: "true", duration_ms: "3" }), 1500));
    // Before settlement window elapses: nothing final.
    expect(eng.tick(1600)).toHaveLength(0);
    // After window: exactly one finalized activity.
    const out = eng.tick(3600);
    expect(out).toHaveLength(1);
    expect((out[0].activity as any).activity_type).toBe("tool.call");
    expect((out[0].activity as any).execution_status).toBe("success");
    // Idempotent: re-ticking emits nothing more.
    expect(eng.tick(9999)).toHaveLength(0);
  });

  it("does not emit a partial pre-only activity before the final result", () => {
    const eng = new FinalityEngine({ settlementMs: 2000, abandonmentMs: 60000 });
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t2", tool_input: {}, cwd: "/w" }, 1000));
    // No terminal yet — should stay open well past settlement (settlement counts from terminal).
    expect(eng.tick(5000)).toHaveLength(0);
  });

  it("finalizes an orphan after the hard timeout, marked as such", () => {
    const eng = new FinalityEngine({ settlementMs: 2000, abandonmentMs: 10000 });
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t3", tool_input: {}, cwd: "/w" }, 1000));
    const out = eng.tick(1000 + 10000);
    expect(out).toHaveLength(1);
    expect((out[0].activity as any).execution_status).toBe("unknown");
    expect(eng.metrics().orphaned).toBe(1);
  });

  it("retains-and-counts late data; never emits a second version of an event_id", () => {
    const eng = new FinalityEngine({ settlementMs: 1000, abandonmentMs: 60000 });
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t4", tool_input: { file_path: "/w/a.txt" }, cwd: "/w", duration_ms: 4 }, 1000));
    const first = eng.tick(2001);
    expect(first).toHaveLength(1);
    // A late OTel result for the same tool arrives after finalization.
    eng.addJournalRecord(jr("otlp-logs", otlpLog("tool_result", { tool_name: "Read", tool_use_id: "t4", success: "true" }), 3000));
    expect(eng.tick(9999)).toHaveLength(0); // no second version
    expect(eng.metrics().lateRecords).toBe(1);
  });

  it("session-close grace finalizes open buckets", () => {
    const eng = new FinalityEngine({ settlementMs: 9_000_000, abandonmentMs: 9_000_000 });
    eng.addJournalRecord(jr("otlp-logs", otlpLog("api_request", { model: "m", request_id: "r1" }), 1000));
    expect(eng.tick(1100)).toHaveLength(0);
    eng.markSessionClosed(S);
    const out = eng.tick(1200);
    expect(out).toHaveLength(1);
    expect((out[0].activity as any).activity_type).toBe("llm.request");
  });
});
