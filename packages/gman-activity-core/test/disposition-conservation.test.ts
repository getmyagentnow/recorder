// Conservation: the admitted denominator is set independently of the disposition sum, so
// `records_received === Σ dispositions` is a real assertion; the ledger proves one-time assignment
// (double-assign throws) and covers every source-record kind, quarantine, and folded duplicate
// spans, plus the legacy-counter equalities.
import { describe, expect, it } from "vitest";
import { normalizeAll, DispositionLedger, classifyObservedEvent, isIntentionalZeroOutput, CLIENT_OPERATIONAL_EVENTS, type SourceRecord } from "../src";

describe("DispositionLedger (one-time assignment)", () => {
  it("assigns each identity once; assignedCount and dispositionSum track", () => {
    const l = new DispositionLedger();
    l.assign("otel-log:c:0", "mapped");
    l.assign("otel-log:c:1", "operational");
    l.assign("hook:h:0", "meta_ignored");
    expect(l.assignedCount).toBe(3);
    expect(l.dispositionSum).toBe(3);
    expect(l.counts).toEqual({ mapped: 1, auxiliary_joined: 0, operational: 1, meta_ignored: 1, unsupported: 0, malformed: 0 });
  });

  it("rejects a second assignment for the same identity (missing/double assignment is a defect)", () => {
    const l = new DispositionLedger();
    l.assign("otel-log:c:0", "mapped");
    expect(() => l.assign("otel-log:c:0", "unsupported")).toThrow(/assigned twice/);
    // dispositionSum stays 1 despite the rejected second assign
    expect(l.dispositionSum).toBe(1);
  });
});

// ---- synthetic mixed-kind capture exercising every disposition + folded span + quarantine ----
const S = "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a";
let ri = 0;
const log = (event_name: string, attrs: Record<string, unknown>): SourceRecord =>
  ({ kind: "otel-log", event_name, attrs: { "session.id": S, "event.name": event_name, ...attrs }, time_unix_nano: "1770000000000000000", capture_id: "otel", record_index: ri++ } as SourceRecord);
const span = (tid: string | undefined): SourceRecord =>
  ({ kind: "otel-span", name: "claude_code.tool", attrs: tid ? { "session.id": S, tool_use_id: tid } : { "session.id": S }, capture_id: "spans", record_index: ri++ } as SourceRecord);
const hook = (event_name: string, payload: Record<string, unknown>): SourceRecord =>
  ({ kind: "hook", event_name, payload: { session_id: S, hook_event_name: event_name, ...payload }, received_at_ms: 1770000000500, capture_id: "hooks", record_index: ri++ } as SourceRecord);
const quarantineRec = (): SourceRecord =>
  ({ kind: "quarantine", reason: "unparseable", byte_length: 10, capture_id: "q", record_index: ri++ } as SourceRecord);

describe("conservation over every admitted record kind", () => {
  const records: SourceRecord[] = [
    log("user_prompt", { "prompt.id": "p1" }),                                    // mapped
    log("api_request", { request_id: "r1", model: "m" }),                          // mapped
    log("assistant_response", { request_id: "r1" }),                               // auxiliary_joined (matched)
    log("mcp_server_connection", { status: "connected" }),                         // operational
    log("hook_registered", { hook_event: "x" }),                                   // meta_ignored
    log("totally_unknown_event", {}),                                              // unsupported
    log("tool_decision", { tool_use_id: "t1", decision: "accept", source: "config" }), // mapped (group t1)
    log("tool_result", { tool_use_id: "t1", success: "true" }),                    // mapped
    span("t1"),                                                                    // mapped (joins t1)
    span("t1"),                                                                    // mapped (folded duplicate)
    span("tX"),                                                                    // unsupported (no group)
    hook("SessionStart", { source: "startup", cwd: "/w" }),                        // mapped
    hook("SomeUnknownHook", {}),                                                   // unsupported
    quarantineRec(),                                                               // malformed
  ];

  it("records_received (independent) equals the admitted count and the disposition sum", () => {
    const s = normalizeAll(records).sessions[0];
    const r = s.report;
    expect(r.records_received).toBe(records.length); // set from the unit, not the sum
    const sum = Object.values(r.dispositions).reduce((a, b) => a + b, 0);
    expect(sum).toBe(records.length); // real conservation — would fail if any kind were unassigned
  });

  it("each kind maps to the expected disposition, incl. folded duplicate span", () => {
    const r = normalizeAll(records).sessions[0].report;
    expect(r.dispositions).toEqual({ mapped: 7, auxiliary_joined: 1, operational: 1, meta_ignored: 1, unsupported: 3, malformed: 1 });
    expect(r.folded_source_duplicates).toBe(1); // the 2nd span for t1; distinct from duplicates_collapsed
    expect(r.correlation_quality).toEqual({ incomplete: 0, ambiguous: 0, uncheckable: 0 });
  });

  it("legacy counters equal their mapped disposition (no drift)", () => {
    const r = normalizeAll(records).sessions[0].report;
    expect(r.dispositions.meta_ignored).toBe(r.dropped_meta);
    expect(r.dispositions.malformed).toBe(r.quarantined_parse_errors);
    expect(r.dispositions.unsupported).toBe(r.unsupported_events);
  });

  it("classifier covers every known family plus unknown/quarantine", () => {
    const fam = (r: SourceRecord) => classifyObservedEvent(r).family;
    expect(fam(log("user_prompt", {}))).toBe("prompt");
    expect(fam(log("api_request", {}))).toBe("llm_request");
    expect(fam(log("assistant_response", {}))).toBe("llm_response");
    expect(fam(log("tool_decision", {}))).toBe("tool_evidence");
    expect(fam(log("subagent_completed", {}))).toBe("subagent");
    expect(fam(log("mcp_server_connection", {}))).toBe("mcp_connection");
    expect(fam(log("hook_registered", {}))).toBe("hook_meta");
    expect(fam(log("hook_execution_start", {}))).toBe("hook_meta");
    expect(fam(log("hook_execution_complete", {}))).toBe("hook_meta");
    expect(fam(log("something_new", {}))).toBe("unknown");
    expect(fam(span("t1"))).toBe("tool_evidence");
    expect(fam(hook("SessionStart", {}))).toBe("session");
    expect(fam(hook("SubagentStart", {}))).toBe("subagent");
    expect(fam(hook("PreToolUse", {}))).toBe("tool_evidence");
    expect(fam(hook("WeirdHook", {}))).toBe("unknown");
    expect(fam(quarantineRec())).toBe("quarantine");
  });
});

// Claude Code 2.1.337 sends client housekeeping events (plugins, managed settings, local
// retention, surveys). They say nothing about the agent's work, so they are operational: no
// activity and no capture.gap, but still counted in the disposition sum.
describe("client operational events", () => {
  const names = ["plugin_loaded", "plugin_installed", "managed_settings_resolved", "retention_sweep", "feedback_survey", "hook_plugin_metrics"];

  it("the set is exactly the reviewed list", () => {
    expect([...CLIENT_OPERATIONAL_EVENTS].sort()).toEqual([...names].sort());
  });

  it("classify as client_operational with intentional zero output", () => {
    for (const n of names) {
      const c = classifyObservedEvent(log(n, {}));
      expect(c).toEqual({ family: "client_operational", zeroOutputPolicy: "intentional" });
      expect(isIntentionalZeroOutput(c.family)).toBe(true);
    }
  });

  it("produce no activities and are counted as operational", () => {
    const recs: SourceRecord[] = [
      log("user_prompt", { "prompt.id": "p9" }),
      ...names.map((n) => log(n, {})),
      log("plugin_loaded", {}),
    ];
    const s = normalizeAll(recs).sessions[0];
    const types = s.activities.map((a: any) => a.activity_type);
    expect(types).toEqual(["prompt.submit"]);
    expect(s.report.dispositions.operational).toBe(names.length + 1);
    expect(s.report.unsupported_events).toBe(0);
    expect(s.report.records_received).toBe(recs.length);
  });

  it("behavioral events we don't map yet still surface as unsupported", () => {
    for (const n of ["api_error", "api_retries_exhausted", "api_refusal", "compaction", "permission_mode_changed", "safety_event", "internal_error", "skill_activated", "auth"]) {
      expect(classifyObservedEvent(log(n, {})).family).toBe("unknown");
    }
    const s = normalizeAll([log("api_error", {}), log("compaction", {})]).sessions[0];
    expect(s.report.unsupported_events).toBe(2);
    expect(s.activities.filter((a: any) => a.activity_type === "capture.gap")).toHaveLength(2);
  });
});
