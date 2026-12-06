import { describe, expect, it } from "vitest";
import { ingestCapture, normalize, type SourceRecord } from "../src";

const S = "11111111-1111-4111-9111-111111111111";

describe("orphans, malformed input, honest degradation", () => {
  it("malformed NDJSON lines quarantine as capture.gap without aborting the batch", () => {
    const good = JSON.stringify({
      recv_ms: 1,
      input: { hook_event_name: "SessionStart", session_id: S, source: "startup", cwd: "/w" },
    });
    const raw = `not json at all\n${good}\n{"broken": \n`;
    const records = ingestCapture(raw, { capture_id: "c", source_kind: "hook-ndjson" });
    const s = normalize(records);
    expect(s.report.quarantined_parse_errors).toBe(2);
    expect(s.activities.filter((a) => a.activity_type === "capture.gap")).toHaveLength(2);
    expect(s.activities.filter((a) => a.activity_type === "session.start")).toHaveLength(1);
    for (const gap of s.activities.filter((a) => a.activity_type === "capture.gap")) {
      expect(gap.normalization_status).toBe("parse_error");
      expect(gap.execution_status).toBe("not_applicable");
      expect(gap.raw_ref?.capture_id).toBe("c");
    }
  });

  it("missing optional fields yield unknown, never rejection", () => {
    const s = normalize([
      {
        kind: "hook",
        event_name: "SessionStart",
        payload: { session_id: S, hook_event_name: "SessionStart" }, // no source, no cwd
        capture_id: "h",
        record_index: 0,
      } as SourceRecord,
    ]);
    const start = s.activities.find((a) => a.activity_type === "session.start")!;
    expect(start.session?.session_source).toBe("unknown");
    expect(start.session?.cwd_present).toBe(false);
    expect(start.observed_at).toBeNull();
    expect(start.normalization_status).toBe("parsed");
  });

  it("multi-session input requires an explicit target for the single-session form", () => {
    const records: SourceRecord[] = [
      {
        kind: "otel-log",
        event_name: "api_request",
        attrs: { "session.id": S, "event.name": "api_request", model: "m", request_id: "r1" },
        time_unix_nano: "1770000000000000000",
        capture_id: "o",
        record_index: 0,
      } as SourceRecord,
      {
        kind: "otel-log",
        event_name: "api_request",
        attrs: { "session.id": "other-session", "event.name": "api_request", model: "m", request_id: "r2" },
        time_unix_nano: "1770000000000000001",
        capture_id: "o",
        record_index: 1,
      } as SourceRecord,
    ];
    // No target + multiple sessions = programmer error, never a majority vote.
    expect(() => normalize(records)).toThrow(TypeError);
    // Explicit target: other-session records are counted as an explicit exclusion.
    const s = normalize(records, { target_session_id: S });
    expect(s.source.source_session_id).toBe(S);
    expect(s.report.foreign_session_records).toBe(1);
    expect(s.activities.filter((a) => a.activity_type === "llm.request")).toHaveLength(1);
  });

  it("an unsupported OTel event (api_error shape unknown) is preserved, not guessed", () => {
    const s = normalize([
      {
        kind: "otel-log",
        event_name: "api_error",
        attrs: { "session.id": S, "event.name": "api_error", some_error_detail: "boom" },
        time_unix_nano: "1770000000000000000",
        capture_id: "o",
        record_index: 0,
      } as SourceRecord,
    ]);
    const a = s.activities[0];
    expect(a.normalization_status).toBe("unsupported");
    expect(a.source.source_event_type).toBe("api_error");
    expect(JSON.stringify(a)).not.toContain("boom"); // value not carried
    expect(s.report.unsupported_events).toBe(1);
  });

  it("a successful tool is never marked failed because normalization struggled", () => {
    // Conflicting streams: OTel says success, hook post exists, durations disagree.
    const s = normalize([
      {
        kind: "otel-log",
        event_name: "tool_result",
        attrs: { "session.id": S, "event.name": "tool_result", tool_name: "Read", tool_use_id: "t", success: "true", duration_ms: "5" },
        time_unix_nano: "1770000000000000000",
        capture_id: "o",
        record_index: 0,
      } as SourceRecord,
      {
        kind: "hook",
        event_name: "PostToolUse",
        payload: { session_id: S, hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t", duration_ms: 9, tool_input: {} },
        capture_id: "h",
        record_index: 0,
      } as SourceRecord,
    ]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.execution_status).toBe("success");
    expect(call.normalization_status).toBe("partial");
  });
});
