// Normalizer guarantees: no secret leaks through metadata names, a hard activity-size limit,
// order-independent conflicting duplicates, batch vs record limits, multi-session input.
import { describe, expect, it } from "vitest";
import { normalize, normalizeAll, ingestCapture, type SourceRecord } from "../src";

const S = "11111111-1111-4111-9111-111111111111";
const SECRET = "sk-THISISASECRET1234567890";

function hook(eventName: string, payload: Record<string, unknown>, idx = 0, cap = "hooks"): SourceRecord {
  return {
    kind: "hook",
    event_name: eventName,
    payload: { session_id: S, hook_event_name: eventName, ...payload },
    received_at_ms: 1770000000000 + idx,
    capture_id: cap,
    record_index: idx,
  };
}
function otelLog(eventName: string, attrs: Record<string, unknown>, idx = 0, cap = "otel"): SourceRecord {
  return {
    kind: "otel-log",
    event_name: eventName,
    attrs: { "session.id": S, "event.name": eventName, ...attrs },
    time_unix_nano: String(1770000000000000000 + idx),
    capture_id: cap,
    record_index: idx,
  };
}

describe("secrets cannot leak through metadata names/identifiers", () => {
  it("secret in an unknown attribute key does not reach output", () => {
    const s = normalize([otelLog("api_request", { model: "m", request_id: "r", [SECRET]: 1 })]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(SECRET);
    const llm = s.activities.find((a) => a.activity_type === "llm.request")!;
    const names = (llm.unknown_field_names ?? []).map((u) => u.name);
    expect(names.some((n) => n.includes("THISISASECRET"))).toBe(false);
    expect(names).toContain("[REDACTED]");
  });

  it("secret in an unsupported event name does not reach source_event_type", () => {
    const s = normalize([hook(SECRET, { foo: 1 })]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(SECRET);
    const gap = s.activities.find((a) => a.normalization_status === "unsupported")!;
    expect(gap.source.source_event_type).toBe("[REDACTED]");
  });

  it("secret in an MCP server segment does not survive tool.mcp_server", () => {
    const s = normalize([
      hook("PreToolUse", { tool_name: `mcp__${SECRET}__query`, tool_use_id: "t1", tool_input: {} }),
      otelLog("tool_result", { tool_name: `mcp__${SECRET}__query`, tool_use_id: "t1", success: "true" }),
    ]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(SECRET);
  });

  it("secret in agent_type does not survive", () => {
    const s = normalize([hook("SubagentStart", { agent_id: "a1", agent_type: SECRET })]);
    expect(JSON.stringify(s)).not.toContain(SECRET);
  });

  it("secret in decision source does not survive", () => {
    const s = normalize([
      hook("PreToolUse", { tool_name: "Read", tool_use_id: "t2", tool_input: {} }),
      otelLog("tool_decision", { tool_name: "Read", tool_use_id: "t2", decision: "accept", source: SECRET }),
      otelLog("tool_result", { tool_name: "Read", tool_use_id: "t2", success: "true" }, 1),
    ]);
    expect(JSON.stringify(s)).not.toContain(SECRET);
  });
});

describe("hard activity-size limit is actually enforced", () => {
  it("a hostile unsupported event name cannot exceed maxActivityBytes", () => {
    const hugeName = "X".repeat(20000);
    const s = normalize([hook(hugeName, { blob: "y".repeat(20000) })], { limits: { maxActivityBytes: 700 } });
    for (const a of s.activities) {
      expect(Buffer.byteLength(JSON.stringify(a), "utf8")).toBeLessThanOrEqual(700);
    }
  });

  it("every activity type stays within a tight budget", () => {
    const s = normalizeAll(
      [
        hook("SessionStart", { source: "startup", cwd: "/w" }),
        hook("PreToolUse", { tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/w/" + "a".repeat(5000) } }, 1),
        otelLog("api_request", { model: "m".repeat(5000), request_id: "r" }),
        hook("SubagentStart", { agent_id: "a", agent_type: "z".repeat(5000) }, 2),
      ],
      { limits: { maxActivityBytes: 700 } }
    );
    for (const sess of s.sessions) {
      for (const a of sess.activities) {
        expect(Buffer.byteLength(JSON.stringify(a), "utf8")).toBeLessThanOrEqual(700);
      }
    }
  });
});

describe("conflicting duplicate tool events are order-independent and honest", () => {
  const dupPre = (order: "ab" | "ba") => {
    const a = hook("PreToolUse", { tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/w/a.txt" }, cwd: "/w" }, 0);
    const b = hook("PreToolUse", { tool_name: "Read", tool_use_id: "t", tool_input: { file_path: "/w/b.txt" }, cwd: "/w" }, 1);
    const res = otelLog("tool_result", { tool_name: "Read", tool_use_id: "t", success: "true" }, 0);
    return order === "ab" ? [a, b, res] : [b, a, res];
  };

  it("reversed conflicting duplicate pre records yield identical output, marked partial", () => {
    const ab = normalize(dupPre("ab"));
    const ba = normalize(dupPre("ba"));
    expect(JSON.stringify(ab)).toBe(JSON.stringify(ba));
    const call = ab.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.normalization_status).toBe("partial");
    expect(call.provenance.conflict_fields).toContain("tool_input");
    // deterministic winner by source key (capture_id, record_index): record 0 => a.txt
    expect(call.tool?.target).toBe("a.txt");
  });

  it("conflicting duplicate decisions are reported, not silently overwritten", () => {
    const mk = (order: "ab" | "ba") => {
      const acc = otelLog("tool_decision", { tool_name: "Read", tool_use_id: "t", decision: "accept", source: "config" }, 0);
      const rej = otelLog("tool_decision", { tool_name: "Read", tool_use_id: "t", decision: "reject", source: "config" }, 1);
      const pre = hook("PreToolUse", { tool_name: "Read", tool_use_id: "t", tool_input: {} }, 0);
      return order === "ab" ? [pre, acc, rej] : [pre, rej, acc];
    };
    const ab = normalize(mk("ab"));
    const ba = normalize(mk("ba"));
    expect(JSON.stringify(ab)).toBe(JSON.stringify(ba));
    const call = ab.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.provenance.conflict_fields).toContain("decision");
  });
});

describe("batch vs record limits; malformed nodes are counted", () => {
  it("a valid >256KB multi-record OTLP batch is not rejected", () => {
    const logRecords = [];
    for (let i = 0; i < 400; i++) {
      logRecords.push({
        timeUnixNano: String(1770000000000000000 + i),
        attributes: [
          { key: "session.id", value: { stringValue: S } },
          { key: "event.name", value: { stringValue: "api_request" } },
          { key: "model", value: { stringValue: "claude" } },
          { key: "request_id", value: { stringValue: "req_" + i } },
          { key: "padding", value: { stringValue: "z".repeat(600) } },
        ],
      });
    }
    const body = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] });
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(256 * 1024);
    const records = ingestCapture(body, { capture_id: "big", source_kind: "otlp-logs" });
    const logs = records.filter((r) => r.kind === "otel-log");
    expect(logs.length).toBe(400);
    expect(records.some((r) => r.kind === "quarantine")).toBe(false);
  });

  it("record-count cap quarantines the excess with a counter", () => {
    const logRecords = [];
    for (let i = 0; i < 20; i++) {
      logRecords.push({
        attributes: [
          { key: "session.id", value: { stringValue: S } },
          { key: "event.name", value: { stringValue: "api_request" } },
          { key: "request_id", value: { stringValue: "r" + i } },
        ],
      });
    }
    const body = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] });
    const records = ingestCapture(body, { capture_id: "c", source_kind: "otlp-logs" }, { maxRecordCount: 5 });
    const limitRec = records.find((r) => r.kind === "quarantine" && (r as any).reason === "record_limit") as any;
    expect(limitRec).toBeDefined();
    expect(limitRec.byte_length).toBe(15); // 20 - 5
  });

  it("damaged nested nodes produce counted quarantine, never silent skip", () => {
    const body = JSON.stringify({
      resourceLogs: [{}, { scopeLogs: [{}, { logRecords: [{ attributes: [{ key: "session.id", value: { stringValue: S } }, { key: "event.name", value: { stringValue: "api_request" } }, { key: "request_id", value: { stringValue: "ok" } }] }] }] }],
    });
    const records = ingestCapture(body, { capture_id: "c", source_kind: "otlp-logs" });
    const quarantined = records.filter((r) => r.kind === "quarantine");
    expect(quarantined.length).toBe(2); // {} resourceLog + {} scopeLog
    const s = normalize(records);
    expect(s.report.quarantined_parse_errors).toBe(2);
    expect(s.activities.filter((a) => a.activity_type === "capture.gap").length).toBe(2);
  });
});

describe("multi-session input preserves every session", () => {
  const twoSessions = (order: "ab" | "ba"): SourceRecord[] => {
    const a = otelLog("api_request", { model: "m", request_id: "ra" }, 0, "cap");
    const b: SourceRecord = {
      kind: "otel-log",
      event_name: "api_request",
      attrs: { "session.id": "22222222-2222-4222-9222-222222222222", "event.name": "api_request", model: "m", request_id: "rb" },
      time_unix_nano: "1770000000000000001",
      capture_id: "cap",
      record_index: 1,
    };
    return order === "ab" ? [a, b] : [b, a];
  };

  it("two equal sessions: both survive, neither wins by majority/lexicographic", () => {
    const batch = normalizeAll(twoSessions("ab"));
    expect(batch.sessions.length).toBe(2);
    const ids = batch.sessions.map((s) => s.source.source_session_id).sort();
    expect(ids).toEqual([S, "22222222-2222-4222-9222-222222222222"]);
    for (const s of batch.sessions) {
      expect(s.activities.filter((a) => a.activity_type === "llm.request").length).toBe(1);
    }
  });

  it("reversed input ordering: identical batch output, no session lost", () => {
    expect(JSON.stringify(normalizeAll(twoSessions("ab")))).toBe(
      JSON.stringify(normalizeAll(twoSessions("ba")))
    );
  });

  it("parent + child session: child activity is not discarded", () => {
    const parent = hook("SessionStart", { source: "startup", cwd: "/w" }, 0);
    const child: SourceRecord = {
      kind: "hook",
      event_name: "SessionStart",
      payload: { session_id: "child-session-xyz", hook_event_name: "SessionStart", source: "startup", cwd: "/w" },
      received_at_ms: 2,
      capture_id: "hooks",
      record_index: 1,
    };
    const batch = normalizeAll([parent, child]);
    expect(batch.sessions.length).toBe(2);
    expect(batch.sessions.some((s) => s.source.source_session_id === "child-session-xyz")).toBe(true);
  });
});
