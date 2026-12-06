// Review blocking #4 / non-blocking #5: sensitive data injected exclusively
// through an unknown source field must not appear in canonical output — only
// its field name and primitive type may.
import { describe, expect, it } from "vitest";
import { normalize, type SourceRecord } from "../src";

const S = "11111111-1111-4111-9111-111111111111";
const SECRET = "sk-live-EXTREMELY-SECRET-VALUE-0987654321";

describe("unknown-field privacy bypass", () => {
  it("unknown hook field: name recorded, value absent", () => {
    const s = normalize([
      {
        kind: "hook",
        event_name: "PreToolUse",
        payload: {
          session_id: S,
          hook_event_name: "PreToolUse",
          tool_name: "Read",
          tool_use_id: "t1",
          tool_input: { file_path: "/w/a.txt" },
          cwd: "/w",
          my_injected_secret: SECRET,
        },
        received_at_ms: 1,
        capture_id: "hooks",
        record_index: 0,
      } as SourceRecord,
    ]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("EXTREMELY");
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    const names = (call.unknown_field_names ?? []).map((u) => u.name);
    expect(names).toContain("my_injected_secret");
  });

  it("unknown OTel attribute: name recorded, value absent", () => {
    const s = normalize([
      {
        kind: "otel-log",
        event_name: "api_request",
        attrs: {
          "session.id": S,
          "event.name": "api_request",
          model: "m",
          request_id: "req_1",
          smuggled_attr: SECRET,
        },
        time_unix_nano: "1770000000000000000",
        capture_id: "otel",
        record_index: 0,
      } as SourceRecord,
    ]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(SECRET);
    const llm = s.activities.find((a) => a.activity_type === "llm.request")!;
    expect((llm.unknown_field_names ?? []).map((u) => u.name)).toContain("smuggled_attr");
  });

  it("unsupported event type: raw payload values never carried", () => {
    const s = normalize([
      {
        kind: "hook",
        event_name: "UserPromptSubmit", // not in the locked set
        payload: {
          session_id: S,
          hook_event_name: "UserPromptSubmit",
          prompt: `please use ${SECRET} for auth`,
        },
        received_at_ms: 1,
        capture_id: "hooks",
        record_index: 0,
      } as SourceRecord,
    ]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("please use");
    const gap = s.activities.find((a) => a.normalization_status === "unsupported")!;
    expect(gap.source.source_event_type).toBe("UserPromptSubmit");
    expect((gap.unknown_field_names ?? []).map((u) => u.name)).toContain("prompt");
  });
});
