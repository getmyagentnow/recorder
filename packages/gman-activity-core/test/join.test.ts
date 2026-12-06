import { describe, expect, it } from "vitest";
import { normalize, type SourceRecord } from "../src";

const S = "11111111-1111-4111-9111-111111111111";

function otelLog(eventName: string, attrs: Record<string, unknown>, idx = 0): SourceRecord {
  return {
    kind: "otel-log",
    event_name: eventName,
    attrs: { "session.id": S, "event.name": eventName, ...attrs },
    time_unix_nano: "1770000000000000000",
    capture_id: "otel",
    record_index: idx,
  };
}

function hook(eventName: string, payload: Record<string, unknown>, idx = 0): SourceRecord {
  return {
    kind: "hook",
    event_name: eventName,
    payload: { session_id: S, hook_event_name: eventName, ...payload },
    received_at_ms: 1770000000500,
    capture_id: "hooks",
    record_index: idx,
  };
}

describe("tool_use_id join", () => {
  it("otel-only tool call: normal call, orphan_reason otel_only, no target", () => {
    const s = normalize([
      otelLog("tool_decision", { tool_name: "Read", tool_use_id: "t1", decision: "accept", source: "config" }),
      otelLog("tool_result", { tool_name: "Read", tool_use_id: "t1", success: "true", duration_ms: "3" }, 1),
    ]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.execution_status).toBe("success");
    expect(call.provenance.orphan_reason).toBe("otel_only");
    expect(call.provenance.otel).toBe(true);
    expect(call.provenance.hook).toBe(false);
    expect(call.tool?.target).toBeUndefined();
    expect(call.privacy.preview_state).toBe("absent");
  });

  it("hook-only tool call: orphan_reason hook_only, no economics", () => {
    const s = normalize([
      hook("PreToolUse", { tool_name: "Read", tool_use_id: "t2", tool_input: { file_path: "/w/a.txt" }, cwd: "/w" }),
      hook("PostToolUse", { tool_name: "Read", tool_use_id: "t2", tool_input: { file_path: "/w/a.txt" }, tool_response: "x", duration_ms: 4, cwd: "/w" }, 1),
    ]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.execution_status).toBe("success");
    expect(call.provenance.orphan_reason).toBe("hook_only");
    expect(call.tool?.target).toBe("a.txt");
    expect(call.occurred_at).toBeNull();
    expect(call.observed_at).not.toBeNull();
  });

  it("pre + reject decision, no post: denied, not an orphan guess", () => {
    const s = normalize([
      hook("PreToolUse", { tool_name: "Bash", tool_use_id: "t3", tool_input: { command: "rm -rf x" } }),
      otelLog("tool_decision", { tool_name: "Bash", tool_use_id: "t3", decision: "reject", source: "config" }),
    ]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.execution_status).toBe("denied");
    expect(call.tool?.decision).toEqual({ decision: "reject", source: "config" });
    // Bash never carries command text in any form
    expect(JSON.stringify(call)).not.toContain("rm -rf");
  });

  it("pre with accept but no post/result: unknown + no_post_event", () => {
    const s = normalize([
      hook("PreToolUse", { tool_name: "Read", tool_use_id: "t4", tool_input: { file_path: "/x" } }),
      otelLog("tool_decision", { tool_name: "Read", tool_use_id: "t4", decision: "accept", source: "config" }),
    ]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.execution_status).toBe("unknown");
    expect(call.provenance.orphan_reason).toBe("no_post_event");
  });

  it("pre alone: unknown + no_decision", () => {
    const s = normalize([hook("PreToolUse", { tool_name: "Read", tool_use_id: "t5", tool_input: {} })]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.execution_status).toBe("unknown");
    expect(call.provenance.orphan_reason).toBe("no_decision");
  });

  it("duration disagreement: OTel wins, partial with conflict field name only", () => {
    const s = normalize([
      hook("PreToolUse", { tool_name: "Read", tool_use_id: "t6", tool_input: { file_path: "/x" } }),
      hook("PostToolUse", { tool_name: "Read", tool_use_id: "t6", tool_input: { file_path: "/x" }, duration_ms: 99 }, 1),
      otelLog("tool_decision", { tool_name: "Read", tool_use_id: "t6", decision: "accept", source: "config" }),
      otelLog("tool_result", { tool_name: "Read", tool_use_id: "t6", success: "true", duration_ms: "3" }, 1),
    ]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.tool?.duration_ms).toBe(3);
    expect(call.normalization_status).toBe("partial");
    expect(call.provenance.conflict_fields).toEqual(["duration_ms"]);
    expect(JSON.stringify(call.provenance.conflict_fields)).not.toContain("99");
  });

  it("duplicate tool_use_id across sources still yields exactly one activity", () => {
    const s = normalize([
      hook("PreToolUse", { tool_name: "Read", tool_use_id: "t7", tool_input: {} }),
      hook("PreToolUse", { tool_name: "Read", tool_use_id: "t7", tool_input: {} }, 5),
      otelLog("tool_result", { tool_name: "Read", tool_use_id: "t7", success: "true" }),
    ]);
    expect(s.activities.filter((a) => a.activity_type === "tool.call")).toHaveLength(1);
  });

  it("source ordinal: unsafe int64 event.sequence rejects to null (never a rounded, corrupt ordinal)", () => {
    // OTLP int64 max arrives as a decimal string; Number() rounds it beyond 2^53.
    const s = normalize([
      otelLog("user_prompt", { "prompt.id": "p1", "event.sequence": "9223372036854775807" }),
    ]);
    const prompt = s.activities.find((a) => a.activity_type === "prompt.submit")!;
    expect(prompt.sequence).toBeNull(); // rejected, not 9223372036854776000
    // A safe boundary value is still preserved exactly.
    const s2 = normalize([otelLog("user_prompt", { "prompt.id": "p2", "event.sequence": "9007199254740991" })]);
    expect(s2.activities.find((a) => a.activity_type === "prompt.submit")!.sequence).toBe(9007199254740991);
    // A joined tool call takes the min valid (safe) contributing ordinal; an unsafe one is ignored.
    const s3 = normalize([
      otelLog("tool_decision", { tool_name: "Read", tool_use_id: "z1", decision: "accept", source: "config", "event.sequence": "9223372036854775807" }),
      otelLog("tool_result", { tool_name: "Read", tool_use_id: "z1", success: "true", "event.sequence": "12" }, 1),
    ]);
    expect(s3.activities.find((a) => a.activity_type === "tool.call")!.sequence).toBe(12);
  });
});
