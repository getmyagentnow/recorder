// gman.summary.v1 acceptance tests.
import { describe, expect, it } from "vitest";
import {
  CONFLICT_FIELD_ALLOWLIST,
  DERIVATION_VERSION,
  deriveSessionSummaryV1,
  isUnavailable,
  sessionSummaryV1Schema,
  type ExtractionEnvelopeV1,
  type SessionSummaryV1,
} from "../src";

let seq = 0;
const eid = () => (++seq).toString(16).padStart(32, "0");
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  event_id_candidate: eid(),
  arrival_id: String(1000 + seq),
  arrival_at: "2026-08-20T00:00:00Z",
  is_anchored: true,
  effective_time: "2026-08-20T00:00:00Z",
  has_valid_occurred_time: true,
  activity_type: "tool.call",
  execution_status: "success",
  normalization_status: "parsed",
  decision: "accept",
  orphan_reason: null,
  provenance_otel: true,
  provenance_hook: true,
  conflict_meta: { kind: "absent" },
  tool_name: "Read",
  tool_target: "src/index.ts",
  tool_is_mcp: false,
  agent_id: null,
  subagent_phase: null,
  schema_version_candidate: "gman.activity.v1",
  ...over,
});
const env = (activities: Record<string, unknown>[], over: Partial<ExtractionEnvelopeV1> = {}): ExtractionEnvelopeV1 => ({
  session_id: "e2e-summary-session",
  total_rows: activities.length,
  max_arrival_id: activities.length ? String(1000 + seq) : null,
  first_arrival_at: activities.length ? "2026-08-20T00:00:00Z" : null,
  last_arrival_at: activities.length ? "2026-08-20T00:10:00Z" : null,
  foreign_contract_rows: 0,
  projection_count: activities.length,
  row_limit_hit: false,
  activities,
  ...over,
});
const derived = (s: SessionSummaryV1) => {
  expect(isUnavailable(s.derived)).toBe(false);
  return s.derived as Exclude<SessionSummaryV1["derived"], { available: false }>;
};

describe("constants & unconstructible claims", () => {
  it("title none, task_outcome and consequence not_derivable for every input", () => {
    const s = deriveSessionSummaryV1(env([row(), row({ execution_status: "failure", decision: null })]));
    expect(s.title).toEqual({ source: "none" });
    const d = derived(s);
    expect(d.execution.task_outcome).toBe("not_derivable");
    expect(d.actions.consequence).toBe("not_derivable");
    expect(sessionSummaryV1Schema.safeParse(s).success).toBe(true);
  });
  it("zod rejects smuggled forbidden keys", () => {
    const s = deriveSessionSummaryV1(env([row()]));
    for (const key of ["completed", "impact", "intent", "score", "quality", "gap"]) {
      expect(sessionSummaryV1Schema.safeParse({ ...s, [key]: true }).success).toBe(false);
    }
  });
  it("no output enum or serialized summary contains banned vocabulary as a field/state name", () => {
    const s = deriveSessionSummaryV1(env([row({ activity_type: "capture.gap", execution_status: "not_applicable", normalization_status: "unsupported", decision: null, tool_name: null, tool_target: null })]));
    const keysAndStates = JSON.stringify(Object.keys(JSON.parse(JSON.stringify(s)))) + JSON.stringify(derived(s).critical_moments.items.map((m) => m.kind));
    for (const banned of ['"gap"', "file write observed", "completed", "impact"]) expect(keysAndStates).not.toContain(banned);
    // the input projection accepts canonical capture.gap; the output kind is capture_coverage_record
    expect(derived(s).critical_moments.items[0]?.kind).toBe("capture_coverage_record");
  });
});

describe("denial ≠ failure; contradictions", () => {
  it("denials never count as failures; no failure attention", () => {
    const s = deriveSessionSummaryV1(env([row({ decision: "reject", execution_status: "denied" }), row({ decision: "reject", execution_status: "denied" })]));
    const d = derived(s);
    expect(d.decisions.denied.count).toBe(2);
    expect(d.execution.outcomes.failure.count).toBe(0);
    expect(d.attention.find((a) => a.code === "execution_failure")).toBeUndefined();
  });
  it("reject+success is producer_contradiction, excluded from both positive counts", () => {
    const s = deriveSessionSummaryV1(env([row({ decision: "reject", execution_status: "success" })]));
    const d = derived(s);
    expect(d.evidence.evidence_conflict.states.producer_contradiction.count).toBe(1);
    expect(d.decisions.denied.count).toBe(0);
    expect(d.execution.outcomes.success.count).toBe(0);
  });
});

describe("dimensions independent; no fusion", () => {
  it("eight dimensions render independently; telemetry_quality absent", () => {
    const s = deriveSessionSummaryV1(env([row({ normalization_status: "partial", conflict_meta: { kind: "array", length: 1, values: ["duration_ms"] } })]));
    const d = derived(s);
    expect(d.evidence.normalization.states.partial.count).toBe(1);
    expect(d.evidence.evidence_conflict.states.conflict_present.count).toBe(1);
    expect(JSON.stringify(s)).not.toContain("telemetry_quality");
  });
  it("attention class/severity fixed by code; inferred unconstructible in v1", () => {
    const s = deriveSessionSummaryV1(env([row({ execution_status: "failure", decision: null })]));
    const item = derived(s).attention.find((a) => a.code === "execution_failure")!;
    expect(item.class).toBe("deterministic");
    expect(item.severity).toBe("high");
    expect(sessionSummaryV1Schema.safeParse({ ...s, derived: { ...derived(s), attention: [{ ...item, class: "inferred" }] } }).success).toBe(false);
  });
  it("not_applicable vs unavailable vs invalid boundaries (decision dim)", () => {
    const s = deriveSessionSummaryV1(env([row({ decision: null }), row({ activity_type: "prompt.submit", decision: null, tool_name: null, tool_target: null })]));
    const d = derived(s);
    expect(d.evidence.decision.states.unavailable.count).toBe(1); // eligible tool.call without decision
  });
  it("correlation quality wholly not_assessable; agent_id affects only delegation", () => {
    const s = deriveSessionSummaryV1(env([row({ activity_type: "subagent.lifecycle", subagent_phase: "start", agent_id: "agent-alpha-1", decision: null, tool_name: null, tool_target: null })]));
    const d = derived(s);
    expect(d.evidence.correlation_quality).toEqual({ assessable: false, reason: "not_assessable_from_cloud_evidence" });
    expect(d.delegation.subagents[0]?.agent_id_short).toBe("agent-al");
  });
  it("invalid occurred_at with valid observed_at is observed_only, never occurred_anchored", () => {
    const s = deriveSessionSummaryV1(env([row({ has_valid_occurred_time: false })]));
    const d = derived(s);
    expect(d.evidence.time_anchoring.states.observed_only.count).toBe(1);
    expect(d.evidence.time_anchoring.states.occurred_anchored.count).toBe(0);
  });
});

describe("evidence links", () => {
  it("every nonzero count linked; links_complete honest; ids from the input set", () => {
    const rows = Array.from({ length: 12 }, () => row());
    const s = deriveSessionSummaryV1(env(rows));
    const tc = derived(s).actions.tool_calls;
    expect(tc.count).toBe(12);
    expect(tc.exemplar_event_ids.length).toBe(8);
    expect(tc.links_complete).toBe(false);
    const inputIds = new Set(rows.map((r) => r.event_id_candidate));
    for (const id of tc.exemplar_event_ids) expect(inputIds.has(id)).toBe(true);
    expect(derived(s).decisions.denied.count).toBe(0);
    expect(derived(s).decisions.denied.exemplar_event_ids).toEqual([]);
  });
  it("non-HEX32 event id ⇒ invalid row referenced only via validated arrival ids", () => {
    const bad = row({ event_id_candidate: "NOT-HEX" });
    const s = deriveSessionSummaryV1(env([bad, row()]));
    const d = derived(s);
    expect(d.invalid_rows.count).toBe(1);
    expect(d.invalid_rows.evidence.exemplar_arrival_ids).toEqual([bad.arrival_id]);
    expect(JSON.stringify(d).includes("NOT-HEX")).toBe(false);
  });
});

describe("parser fail-closed boundary", () => {
  it("secrets, absolute/UNC/traversal paths, control chars, oversize, out-of-enum, bad conflict_meta ⇒ invalid, never repaired", () => {
    const cases = [
      row({ tool_target: "/etc/passwd" }),
      row({ tool_target: "..\\..\\x" }),
      row({ tool_name: "sk-" + "a".repeat(40) }),
      row({ tool_name: "bad\u0000name" }),
      row({ agent_id: "x".repeat(65) }),
      row({ execution_status: "definitely_fine" }),
      row({ conflict_meta: { kind: "not_array" } }),
      row({ conflict_meta: { kind: "array", length: 17, values: Array.from({ length: 17 }, (_, i) => `f${i}`) } }),
      row({ provenance_otel: false, provenance_hook: false }),
    ];
    const s = deriveSessionSummaryV1(env(cases));
    const d = derived(s);
    expect(d.invalid_rows.count).toBe(cases.length);
    expect(d.actions.tool_calls.count).toBe(0);
    const text = JSON.stringify(s);
    expect(text).not.toContain("/etc/passwd");
    expect(text).not.toContain("sk-");
  });
  it("conflict names outside the seven-name allowlist bucket to other; all seven pass through", () => {
    const rows = CONFLICT_FIELD_ALLOWLIST.map((name) => row({ conflict_meta: { kind: "array", length: 1, values: [name] } }));
    rows.push(row({ conflict_meta: { kind: "array", length: 1, values: ["mystery_field"] } }));
    const d = derived(deriveSessionSummaryV1(env(rows)));
    for (const name of CONFLICT_FIELD_ALLOWLIST) expect(d.evidence.evidence_conflict.by_field[name]).toBe(1);
    expect(d.evidence.evidence_conflict.by_field.other).toBe(1);
  });
});

describe("coexistence matrix", () => {
  it("failure then success both persist; moments carry both in order", () => {
    const f = row({ execution_status: "failure", decision: null });
    const ok = row({ execution_status: "success", decision: null });
    const d = derived(deriveSessionSummaryV1(env([f, ok])));
    expect(d.execution.outcomes.failure.count).toBe(1);
    expect(d.execution.outcomes.success.count).toBe(1);
    expect(d.critical_moments.items[0]?.kind).toBe("failure");
  });
  it("subagent start without stop is Unavailable, never dropped or 'running'", () => {
    const d = derived(deriveSessionSummaryV1(env([row({ activity_type: "subagent.lifecycle", subagent_phase: "start", agent_id: "agent-b", decision: null, tool_name: null, tool_target: null })])));
    expect(d.delegation.subagents[0]?.started.count).toBe(1);
    expect(isUnavailable(d.delegation.subagents[0]?.stopped)).toBe(true);
  });
  it("by_family ordering (calls desc, family asc), phases as maximal runs, targets dedup in first-occurrence order", () => {
    const rows = [row({ tool_name: "Bash", tool_target: "a.ts" }), row({ tool_name: "Bash", tool_target: "a.ts" }), row({ tool_name: "Read", tool_target: "b.ts" }), row({ tool_name: "Bash", tool_target: "c.ts" })];
    const d = derived(deriveSessionSummaryV1(env(rows)));
    expect(d.actions.by_family.entries.map((e) => e.family)).toEqual(["Bash", "Read"]);
    const desc = d.descriptors as Exclude<typeof d.descriptors, { available: false }>;
    expect(desc.phases.map((p) => p.families[0])).toEqual(["Bash", "Read", "Bash"]);
    expect(d.actions.targets_sample).toEqual(["a.ts", "b.ts", "c.ts"]);
  });
  it("write family closed set + moment mapping + deterministic 32-cap selection", () => {
    const writes = [row({ tool_name: "Write", execution_status: "success", decision: null }), row({ tool_name: "Edit", execution_status: "success", decision: null })];
    const filler = Array.from({ length: 40 }, () => row({ execution_status: "failure", decision: null, tool_name: "Bash" }));
    const d = derived(deriveSessionSummaryV1(env([...writes, ...filler])));
    expect(d.actions.write_tool_calls_with_success_status.count).toBe(2);
    expect(d.critical_moments.total_matching).toBe(42);
    expect(d.critical_moments.truncated).toBe(true);
    expect(d.critical_moments.items.length).toBeLessThanOrEqual(32);
    const kinds = new Set(d.critical_moments.items.map((m) => m.kind));
    expect(kinds.has("write_success_status")).toBe(true); // first/last per kind survive the fill
    expect(kinds.has("failure")).toBe(true);
  });
});

describe("cap, watermark, foreign, empty", () => {
  it("capped result is structurally encodable and enforced by zod", () => {
    const s = deriveSessionSummaryV1(env([row()], { row_limit_hit: true, total_rows: 30000, max_arrival_id: "99999" }));
    expect(isUnavailable(s.derived) && (s.derived as { reason: string }).reason === "extraction_incomplete").toBe(true);
    expect(isUnavailable(s.observation.session_start)).toBe(true);
    expect(s.input_watermark.total_rows).toBe(30000);
    expect(sessionSummaryV1Schema.safeParse(s).success).toBe(true);
    const smuggled = { ...s, derived: derived(deriveSessionSummaryV1(env([row()]))) };
    expect(sessionSummaryV1Schema.safeParse(smuggled).success).toBe(false); // concrete derived + row_limit_hit rejected
  });
  it("foreign rows excluded from population but move the identity via total_rows", () => {
    const a = deriveSessionSummaryV1(env([row()], { total_rows: 1, foreign_contract_rows: 0 }));
    const b = deriveSessionSummaryV1(env([row(), row({ schema_version_candidate: "gman.activity.v2" })], { total_rows: 2, foreign_contract_rows: 1, max_arrival_id: "2002" }));
    expect(derived(b).actions.tool_calls.count).toBe(1); // foreign row not in the population
    expect(b.input_watermark.matching_activity_count).toBe(1);
    expect(b.input_watermark.total_rows).not.toBe(a.input_watermark.total_rows); // identity moved
    expect(b.aggregation.foreign_contract_rows).toBe(1);
  });
  it("empty session — null watermark, unavailable session_start, zero counts, extraction_complete", () => {
    const s = deriveSessionSummaryV1(env([]));
    expect(s.input_watermark).toEqual({ max_arrival_id: null, total_rows: 0, matching_activity_count: 0 });
    expect(isUnavailable(s.observation.session_start)).toBe(true);
    expect(derived(s).actions.tool_calls.count).toBe(0);
    expect(s.aggregation.extraction_complete).toBe(true);
    expect(sessionSummaryV1Schema.safeParse(s).success).toBe(true);
  });
});

describe("determinism & golden", () => {
  it("identical inputs ⇒ byte-identical output; snapshot pins derivation_version semantics", () => {
    seq = 500;
    const rows = [row(), row({ execution_status: "failure", decision: null }), row({ activity_type: "session.start", decision: null, tool_name: null, tool_target: null })];
    const a = JSON.stringify(deriveSessionSummaryV1(env(rows)));
    seq = 500;
    const rows2 = [row(), row({ execution_status: "failure", decision: null }), row({ activity_type: "session.start", decision: null, tool_name: null, tool_target: null })];
    const b = JSON.stringify(deriveSessionSummaryV1(env(rows2)));
    expect(a).toBe(b);
    expect(DERIVATION_VERSION).toBe("1.0.0");
    expect(JSON.parse(a)).toMatchSnapshot();
  });
});

describe("adapter neutrality", () => {
  it("the summary module references no adapter lifecycle names", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    for (const f of ["types.ts", "projection.ts", "derive.ts"]) {
      const src = fs.readFileSync(path.join(__dirname, "../src/summary", f), "utf8");
      for (const name of ["SessionStart", "PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop", "UserPromptSubmit", "claude"]) {
        expect(src.includes(name), `${f} must not reference ${name}`).toBe(false);
      }
    }
  });
});
