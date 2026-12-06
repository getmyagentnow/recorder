// Review blocking #6: byte limits act before JSON.parse on the untrusted
// boundary; depth caps after; output bound degrades predictably.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ingestCapture, normalize, type SourceRecord } from "../src";

const S = "11111111-1111-4111-9111-111111111111";

afterEach(() => vi.restoreAllMocks());

describe("hostile-input limits", () => {
  it("never calls JSON.parse on an oversized NDJSON line", () => {
    const spy = vi.spyOn(JSON, "parse");
    const big = JSON.stringify({
      recv_ms: 1,
      input: { hook_event_name: "PreToolUse", session_id: S, filler: "x".repeat(300 * 1024) },
    });
    const records = ingestCapture(big + "\n", { capture_id: "c", source_kind: "hook-ndjson" });
    expect(records).toHaveLength(1);
    expect(records[0].kind).toBe("quarantine");
    expect((records[0] as any).reason).toBe("oversized");
    const parsedBig = spy.mock.calls.some(([arg]) => typeof arg === "string" && arg.length > 256 * 1024);
    expect(parsedBig).toBe(false);
  });

  it("never calls JSON.parse on a whole-body capture over maxCaptureBytes (a batch bound, not per-record)", () => {
    const spy = vi.spyOn(JSON, "parse");
    const big = `{"resourceLogs": ["${"y".repeat(300 * 1024)}"]}`;
    // Per-record cap must not reject a whole batch; only the transport cap does.
    const records = ingestCapture(big, { capture_id: "c", source_kind: "otlp-logs" }, { maxCaptureBytes: 200 * 1024 });
    expect(records[0].kind).toBe("quarantine");
    expect((records[0] as any).reason).toBe("oversized");
    expect(spy.mock.calls.some(([a]) => typeof a === "string" && a.length > 200 * 1024)).toBe(false);
  });

  it("quarantines nesting depth over the cap", () => {
    let deep = '{"hook_event_name":"PreToolUse","session_id":"' + S + '","d":';
    deep += "[".repeat(40) + "1" + "]".repeat(40) + "}";
    const records = ingestCapture(deep + "\n", { capture_id: "c", source_kind: "hook-ndjson" });
    expect(records[0].kind).toBe("quarantine");
    expect((records[0] as any).reason).toBe("too_deep");
  });

  it("degrades an over-budget activity to partial instead of dropping it", () => {
    const payload: Record<string, unknown> = {
      session_id: S,
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_use_id: "t-big",
      tool_input: { file_path: "/w/" + "a".repeat(500) + ".txt" },
      cwd: "/w",
    };
    for (let i = 0; i < 32; i++) payload[`extra_${String(i).padStart(2, "0")}`] = i;
    const s = normalize(
      [
        {
          kind: "hook",
          event_name: "PreToolUse",
          payload,
          received_at_ms: 1,
          capture_id: "hooks",
          record_index: 0,
        } as SourceRecord,
      ],
      { limits: { maxActivityBytes: 700 } }
    );
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    const size = Buffer.byteLength(JSON.stringify(call), "utf8");
    expect(size).toBeLessThanOrEqual(700); // The limit is the limit — no tolerance
    expect(call.normalization_status).toBe("partial");
    expect(call.unknown_field_names).toBeUndefined();
  });

  it("rejects a maxActivityBytes below the guaranteed-fit floor as a programmer error", () => {
    expect(() => normalize([], { limits: { maxActivityBytes: 100 } })).toThrow(TypeError);
  });

  it("caps unknown_field_names at the configured maximum", () => {
    const payload: Record<string, unknown> = {
      session_id: S,
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_use_id: "t-u",
      tool_input: {},
    };
    for (let i = 0; i < 60; i++) payload[`u${i}`] = i;
    const s = normalize([
      { kind: "hook", event_name: "PreToolUse", payload, received_at_ms: 1, capture_id: "h", record_index: 0 } as SourceRecord,
    ]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect((call.unknown_field_names ?? []).length).toBeLessThanOrEqual(32);
  });
});
