// Input hardening: sanitized envelopes, host-independent path handling, duplicate disagreement,
// consistent record limits across adapters, hostile timestamps.
import { describe, expect, it } from "vitest";
import { normalize, normalizeAll, ingestCapture, safeMetadataString, type SourceRecord } from "../src";

const SECRET = "sk-THISISASECRET1234567890";

function otelLog(session: string, eventName: string, attrs: Record<string, unknown>, idx = 0): SourceRecord {
  return {
    kind: "otel-log",
    event_name: eventName,
    attrs: { "session.id": session, "event.name": eventName, ...attrs },
    time_unix_nano: String(1770000000000000000 + idx),
    capture_id: "otel",
    record_index: idx,
  };
}
function hook(session: string, eventName: string, payload: Record<string, unknown>, idx = 0): SourceRecord {
  return {
    kind: "hook",
    event_name: eventName,
    payload: { session_id: session, hook_event_name: eventName, ...payload },
    received_at_ms: 1770000000000 + idx,
    capture_id: "hooks",
    record_index: idx,
  };
}

describe("session/batch envelope is sanitized", () => {
  it("secret-shaped session id does not survive in the batch envelope", () => {
    const batch = normalizeAll([otelLog(SECRET, "api_request", { model: "m", request_id: "r" })]);
    const text = JSON.stringify(batch);
    expect(text).not.toContain(SECRET);
    expect(batch.sessions[0].source.source_session_id).toBe("[REDACTED]");
  });

  it("single-session envelope is sanitized too", () => {
    const s = normalize([hook(SECRET, "SessionStart", { source: "startup", cwd: "/w" })]);
    expect(JSON.stringify(s)).not.toContain(SECRET);
    expect(s.source.source_session_id).toBe("[REDACTED]");
  });
});

describe("path protection is host-OS-independent", () => {
  const S = "11111111-1111-4111-9111-111111111111";
  const call = (filePath: string, cwd?: string) =>
    normalize([
      hook(S, "PreToolUse", { tool_name: "Read", tool_use_id: "t", tool_input: { file_path: filePath }, ...(cwd ? { cwd } : {}) }),
      otelLog(S, "tool_result", { tool_name: "Read", tool_use_id: "t", success: "true" }),
    ]).activities.find((a) => a.activity_type === "tool.call")!;

  it("Windows drive path emits basename only, no drive/user prefix", () => {
    const c = call("C:\\Users\\alice\\secret.txt");
    expect(c.tool?.target).toBe("secret.txt");
    expect(c.privacy.paths).toBe("basename_only");
    expect(JSON.stringify(c)).not.toContain("alice");
    expect(JSON.stringify(c)).not.toContain("C:");
  });

  it("Windows UNC path emits basename only", () => {
    const c = call("\\\\server\\share\\team\\report.docx");
    expect(c.tool?.target).toBe("report.docx");
    expect(JSON.stringify(c)).not.toContain("server");
  });

  it("Windows path relativizes against a Windows cwd", () => {
    const c = call("C:\\proj\\src\\a.ts", "C:\\proj");
    expect(c.tool?.target).toBe("src/a.ts");
    expect(c.privacy.paths).toBe("relative");
  });

  it("POSIX path relativizes against a POSIX cwd", () => {
    const c = call("/home/u/proj/src/a.ts", "/home/u/proj");
    expect(c.tool?.target).toBe("src/a.ts");
    expect(c.privacy.paths).toBe("relative");
  });

  it("out-of-repository POSIX path falls back to basename, no home prefix", () => {
    const c = call("/etc/passwd", "/home/u/proj");
    expect(c.tool?.target).toBe("passwd");
    expect(c.privacy.paths).toBe("basename_only");
    expect(JSON.stringify(c)).not.toContain("/home/u");
  });

  it("mixed-flavor cwd never yields an absolute-looking target", () => {
    const c = call("C:\\Users\\bob\\x.txt", "/home/u/proj");
    expect(c.tool!.target!.startsWith("/")).toBe(false);
    expect(c.tool!.target!.includes(":\\")).toBe(false);
    expect(c.tool?.target).toBe("x.txt");
  });
});

describe("duplicate disagreement covers all derived fields", () => {
  const S = "11111111-1111-4111-9111-111111111111";

  it("same target, different input size => partial, byte-identical under reversal", () => {
    const a = hook(S, "PreToolUse", { tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/w/a.txt", extra: "x" }, cwd: "/w" }, 0);
    const b = hook(S, "PreToolUse", { tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/w/a.txt", extra: "xxxxxxxxxx" }, cwd: "/w" }, 1);
    const res = otelLog(S, "tool_result", { tool_name: "Read", tool_use_id: "t", success: "true" });
    const fwd = normalize([a, b, res]);
    const rev = normalize([b, a, res]);
    expect(JSON.stringify(fwd)).toBe(JSON.stringify(rev));
    const call = fwd.activities.find((x) => x.activity_type === "tool.call")!;
    expect(call.normalization_status).toBe("partial");
    expect(call.provenance.conflict_fields).toContain("tool_input");
  });

  it("same status, different output size => partial via tool_result fingerprint", () => {
    const r1 = otelLog(S, "tool_result", { tool_name: "Read", tool_use_id: "t", success: "true", tool_result_size_bytes: "100" }, 0);
    const r2 = otelLog(S, "tool_result", { tool_name: "Read", tool_use_id: "t", success: "true", tool_result_size_bytes: "9999" }, 1);
    const pre = hook(S, "PreToolUse", { tool_name: "Read", tool_use_id: "t", tool_input: {} });
    const fwd = normalize([pre, r1, r2]);
    const rev = normalize([pre, r2, r1]);
    expect(JSON.stringify(fwd)).toBe(JSON.stringify(rev));
    const call = fwd.activities.find((x) => x.activity_type === "tool.call")!;
    expect(call.normalization_status).toBe("partial");
    expect(call.provenance.conflict_fields).toContain("tool_result");
    expect(JSON.stringify(call)).not.toContain("9999"); // values never in conflict output
  });
});

describe("logical-record limits are consistent across every adapter", () => {
  const S = "11111111-1111-4111-9111-111111111111";

  it("one ~300KB OTLP span is rejected by the per-record byte cap", () => {
    const span = { name: "claude_code.tool", attributes: [{ key: "session.id", value: { stringValue: S } }, { key: "pad", value: { stringValue: "z".repeat(300 * 1024) } }] };
    const body = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] });
    const records = ingestCapture(body, { capture_id: "t", source_kind: "otlp-traces" });
    expect(records.filter((r) => r.kind === "otel-span")).toHaveLength(0);
    expect(records.some((r) => r.kind === "quarantine" && (r as any).reason === "oversized")).toBe(true);
  });

  it("a valid large multi-span batch (>256KB) is accepted", () => {
    const spans = [];
    for (let i = 0; i < 300; i++) {
      spans.push({ name: "claude_code.tool", attributes: [{ key: "session.id", value: { stringValue: S } }, { key: "tool_use_id", value: { stringValue: "t" + i } }, { key: "pad", value: { stringValue: "y".repeat(900) } }] });
    }
    const body = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
    expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024);
    const records = ingestCapture(body, { capture_id: "t", source_kind: "otlp-traces" });
    expect(records.filter((r) => r.kind === "otel-span")).toHaveLength(300);
  });

  it("hook-json array honors maxRecordCount", () => {
    const arr = [];
    for (let i = 0; i < 10; i++) arr.push({ session_id: S, hook_event_name: "SessionStart", source: "startup", cwd: "/w" });
    const records = ingestCapture(JSON.stringify(arr), { capture_id: "h", source_kind: "hook-json" }, { maxRecordCount: 3 });
    const hooks = records.filter((r) => r.kind === "hook");
    expect(hooks.length).toBe(3);
    const marker = records.find((r) => r.kind === "quarantine" && (r as any).reason === "record_limit") as any;
    expect(marker.byte_length).toBe(7);
  });

  it("malformed nodes count against the same cap (not unbounded)", () => {
    const resourceLogs = [];
    for (let i = 0; i < 20; i++) resourceLogs.push({}); // 20 malformed nodes
    const body = JSON.stringify({ resourceLogs });
    const records = ingestCapture(body, { capture_id: "c", source_kind: "otlp-logs" }, { maxRecordCount: 3 });
    const quarantines = records.filter((r) => r.kind === "quarantine" && (r as any).reason === "invalid_shape");
    expect(quarantines.length).toBe(3); // capped, not 20
    const marker = records.find((r) => r.kind === "quarantine" && (r as any).reason === "record_limit") as any;
    expect(marker.byte_length).toBe(17);
  });
});

describe("hostile timestamps never throw", () => {
  const S = "11111111-1111-4111-9111-111111111111";

  it("finite out-of-range time_unix_nano yields null occurred_at, no throw", () => {
    let s: ReturnType<typeof normalize>;
    expect(() => {
      s = normalize([
        {
          kind: "otel-log",
          event_name: "api_request",
          attrs: { "session.id": S, "event.name": "api_request", model: "m", request_id: "r" },
          time_unix_nano: "9000000000000000000000", // ~2.85e14 years — out of Date range
          capture_id: "o",
          record_index: 0,
        } as SourceRecord,
      ]);
    }).not.toThrow();
    const llm = s!.activities.find((a) => a.activity_type === "llm.request")!;
    expect(llm.occurred_at).toBeNull();
  });

  it("normal, boundary, negative, and malformed timestamps behave", () => {
    const mk = (nano: string) =>
      normalize([
        { kind: "otel-log", event_name: "api_request", attrs: { "session.id": S, "event.name": "api_request", model: "m", request_id: "r" }, time_unix_nano: nano, capture_id: "o", record_index: 0 } as SourceRecord,
      ]).activities.find((a) => a.activity_type === "llm.request")!;
    expect(mk("1770000000000000000").occurred_at).toMatch(/^20/); // normal
    expect(mk("-5").occurred_at).toBeNull(); // negative
    expect(mk("not-a-number").occurred_at).toBeNull(); // malformed
    // 8.64e15 ms is the exact max valid Date; represented in nanos it stays valid.
    expect(mk("8640000000000000000000").occurred_at).not.toBeNull(); // boundary valid
    expect(mk("10000000000000000000000").occurred_at).toBeNull(); // 1e16 ms — past max
  });

  it("hostile received_at_ms does not throw either", () => {
    expect(() =>
      normalize([hook(S, "SessionStart", { source: "startup", cwd: "/w" })].map((r) => ({ ...r, received_at_ms: 8.7e15 })) as SourceRecord[])
    ).not.toThrow();
  });
});

describe("safeMetadataString unit", () => {
  it("bounds length and redacts secrets", () => {
    expect(safeMetadataString("x".repeat(500)).length).toBe(128);
    expect(safeMetadataString(SECRET)).toBe("[REDACTED]");
    expect(safeMetadataString("normal-value")).toBe("normal-value");
  });
});
