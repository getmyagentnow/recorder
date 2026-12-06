// gman.summary.v1 adversarial regressions: each block pins one reproducer from an external review.
import { describe, expect, it } from "vitest";
import {
  CONFLICT_FIELD_ALLOWLIST,
  deriveSessionSummaryV1,
  ExtractionInconsistencyError,
  isUnavailable,
  sessionSummaryV1Schema,
  type ExtractionEnvelopeV1,
  type SessionSummaryV1,
} from "../src";

let seq = 9000;
const eid = () => (++seq).toString(16).padStart(32, "0");
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  event_id_candidate: eid(),
  arrival_id: String(50_000 + seq),
  arrival_at: "2026-08-20T01:00:00Z",
  is_anchored: true,
  effective_time: "2026-08-20T01:00:00Z",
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
  ...{ schema_version_candidate: "gman.activity.v1" },
  ...over,
});
const env = (activities: Record<string, unknown>[], over: Partial<ExtractionEnvelopeV1> = {}): ExtractionEnvelopeV1 => ({
  session_id: "adv-session",
  total_rows: activities.length,
  max_arrival_id: activities.length ? String(50_000 + seq) : null,
  first_arrival_at: activities.length ? "2026-08-20T01:00:00Z" : null,
  last_arrival_at: activities.length ? "2026-08-20T01:10:00Z" : null,
  foreign_contract_rows: 0,
  projection_count: activities.length,
  row_limit_hit: false,
  activities,
  ...over,
});
const derived = (s: SessionSummaryV1) => s.derived as Exclude<SessionSummaryV1["derived"], { available: false }>;

describe("inconsistent extraction envelopes fail closed (never a summary)", () => {
  const throws = (e: unknown) => expect(() => deriveSessionSummaryV1(e)).toThrow(ExtractionInconsistencyError);
  it("the review reproducer: uncapped envelope claiming more rows than it projects", () => {
    throws(env([row()], { total_rows: 2, projection_count: 1 }));
  });
  it("projection_count disagreeing with activities.length", () => {
    throws(env([row()], { projection_count: 2 }));
  });
  it("foreign_contract_rows exceeding total_rows", () => {
    throws(env([row()], { foreign_contract_rows: 5 }));
  });
  it("parser-observed foreign rows disagreeing with envelope metadata", () => {
    throws(env([row({ schema_version_candidate: "gman.activity.v2" })], { foreign_contract_rows: 0 }));
  });
  it("empty-set algebra: non-null watermark/timestamps on an empty set", () => {
    throws(env([], { max_arrival_id: "1" }));
    throws(env([], { first_arrival_at: "2026-08-20T01:00:00Z" }));
  });
  it("non-empty set with null watermark or timestamps", () => {
    throws(env([row()], { max_arrival_id: null }));
    throws(env([row()], { last_arrival_at: null }));
  });
  it("row_limit_hit with a set inside the cap; unknown envelope keys; unsafe integers", () => {
    throws(env([row()], { row_limit_hit: true, total_rows: 10 }));
    throws({ ...env([row()]), extra_key: 1 });
    throws(env([row()], { total_rows: 2 ** 53 } as never));
  });
});

describe("exact projection boundary", () => {
  it("an unknown/raw side-channel key invalidates the row and its content never appears", () => {
    const bad = row({ raw_payload: "sk-" + "b".repeat(40) } as never);
    const s = deriveSessionSummaryV1(env([bad, row()]));
    expect(derived(s).invalid_rows.count).toBe(1);
    expect(JSON.stringify(s)).not.toContain("sk-");
  });
  it("missing/malformed arrival_at, malformed effective_time, anchored-without-time ⇒ invalid", () => {
    for (const bad of [row({ arrival_at: null }), row({ arrival_at: "yesterday" }), row({ effective_time: "not-a-time" }), row({ is_anchored: true, effective_time: null })]) {
      expect(derived(deriveSessionSummaryV1(env([bad]))).invalid_rows.count).toBe(1);
    }
  });
  it("conflict names pass the same fail-closed policy (secret/path names invalidate)", () => {
    for (const name of ["sk-" + "c".repeat(40), "/etc/shadow"]) {
      const bad = row({ conflict_meta: { kind: "array", length: 1, values: [name] } });
      const s = deriveSessionSummaryV1(env([bad]));
      expect(derived(s).invalid_rows.count).toBe(1);
      expect(JSON.stringify(s)).not.toContain(name);
    }
  });
  it("every string slot swept with secret + absolute path + control + oversize", () => {
    const slots: [string, (v: string) => Record<string, unknown>][] = [
      ["tool_name", (v) => row({ tool_name: v })],
      ["tool_target", (v) => row({ tool_target: v })],
      ["agent_id", (v) => row({ activity_type: "subagent.lifecycle", subagent_phase: "start", agent_id: v, tool_name: null, tool_target: null, decision: null })],
    ];
    const evils = ["sk-" + "d".repeat(40), "/abs/path", "a\u0000b", "x".repeat(4000)];
    for (const [, mk] of slots) {
      for (const evil of evils) {
        expect(derived(deriveSessionSummaryV1(env([mk(evil)]))).invalid_rows.count, `${evil.slice(0, 12)}`).toBe(1);
      }
    }
  });
  it("relative targets are reduced to basename-only presentation after validation", () => {
    const s = deriveSessionSummaryV1(env([row({ tool_target: "src/private/file.ts" })]));
    expect(derived(s).actions.targets_sample).toEqual(["file.ts"]);
    expect(JSON.stringify(derived(s).actions)).not.toContain("src/private");
  });
});

describe("literal populations and coexistence", () => {
  it("a prompt.submit carrying decision:accept never counts as a decision; it is not_applicable", () => {
    const s = deriveSessionSummaryV1(env([row({ activity_type: "prompt.submit", decision: "accept", tool_name: null, tool_target: null })]));
    const d = derived(s);
    expect(d.decisions.accepted.count).toBe(0);
    expect(d.evidence.decision.states.not_applicable.count).toBe(1);
  });
  it("a lifecycle row without a valid phase is invalid and creates no subagent", () => {
    const s = deriveSessionSummaryV1(env([row({ activity_type: "subagent.lifecycle", subagent_phase: null, agent_id: "agent-x", tool_name: null, tool_target: null, decision: null })]));
    const d = derived(s);
    expect(d.invalid_rows.count).toBe(1);
    expect(d.delegation.total_subagents).toBe(0);
  });
  it("duplicate lifecycle starts/stops are all counted, never collapsed", () => {
    const mk = (phase: string) => row({ activity_type: "subagent.lifecycle", subagent_phase: phase, agent_id: "agent-dup", tool_name: null, tool_target: null, decision: null });
    const d = derived(deriveSessionSummaryV1(env([mk("start"), mk("start"), mk("stop"), mk("stop")])));
    expect(d.delegation.subagents[0]?.started.count).toBe(2);
    expect((d.delegation.subagents[0]?.stopped as { count: number }).count).toBe(2);
  });
  it("a contradictory row keeps its independent conflict evidence and attention", () => {
    const bad = row({ decision: "reject", execution_status: "success", conflict_meta: { kind: "array", length: 1, values: ["execution_status"] } });
    const d = derived(deriveSessionSummaryV1(env([bad])));
    expect(d.evidence.evidence_conflict.states.producer_contradiction.count).toBe(1);
    expect(d.evidence.evidence_conflict.states.conflict_present.count).toBe(1); // Not erased
    expect(d.attention.some((a) => a.code === "source_field_conflict")).toBe(true);
    expect(d.decisions.denied.count).toBe(0);
    expect(d.execution.outcomes.success.count).toBe(0);
  });
  it("phase-span exemplars include the last row of a long run (first+last+fill)", () => {
    const rows = Array.from({ length: 12 }, () => row({ tool_name: "Bash" }));
    const d = derived(deriveSessionSummaryV1(env(rows)));
    const span = (d.descriptors as { phases: { activity_span: { exemplar_event_ids: string[] } }[] }).phases[0].activity_span;
    expect(span.exemplar_event_ids).toContain(rows[0].event_id_candidate);
    expect(span.exemplar_event_ids).toContain(rows[11].event_id_candidate);
    expect(span.exemplar_event_ids.length).toBe(8);
  });
  it("invalid rows surface in the evidence-conflict dimension via arrival ids", () => {
    const bad = row({ execution_status: "nonsense" });
    const d = derived(deriveSessionSummaryV1(env([bad, row()])));
    expect(d.evidence.evidence_conflict.invalid_row.count).toBe(1);
    expect(d.evidence.evidence_conflict.invalid_row.exemplar_arrival_ids).toEqual([bad.arrival_id]);
  });
});

describe("the zod mirror rejects every forbidden state", () => {
  const good = () => deriveSessionSummaryV1(env([row(), row({ execution_status: "failure", decision: null })]));
  const reject = (mut: (s: ReturnType<typeof good>) => unknown) => expect(sessionSummaryV1Schema.safeParse(mut(JSON.parse(JSON.stringify(good())))).success).toBe(false);
  it("invented dimension states are unrepresentable", () => {
    reject((s) => {
      (derived(s).evidence.normalization.states as Record<string, unknown>).made_up = { exemplar_event_ids: [], count: 0, links_complete: true };
      return s;
    });
  });
  it("arbitrary by_field keys are rejected; the seven names + other pass", () => {
    reject((s) => {
      derived(s).evidence.evidence_conflict.by_field.bogus_key = 1;
      return s;
    });
    const s = JSON.parse(JSON.stringify(good()));
    for (const n of CONFLICT_FIELD_ALLOWLIST) derived(s).evidence.evidence_conflict.by_field[n] = 1;
    derived(s).evidence.evidence_conflict.by_field.other = 1;
    expect(sessionSummaryV1Schema.safeParse(s).success).toBe(true);
  });
  it("dishonest invalid-row links are rejected (count 9, zero exemplars, links_complete true)", () => {
    reject((s) => {
      derived(s).invalid_rows = { count: 9, evidence: { exemplar_arrival_ids: [], count: 9, links_complete: true } };
      (derived(s).evidence.evidence_conflict as { invalid_row: unknown }).invalid_row = { exemplar_arrival_ids: [], count: 9, links_complete: true };
      return s;
    });
  });
  it("a capped summary with a concrete session_start is rejected; so is extraction_complete=row_limit_hit", () => {
    const capped = deriveSessionSummaryV1(env(Array.from({ length: 3 }, () => row()), { row_limit_hit: true, total_rows: 30_000, projection_count: 3 }));
    expect(isUnavailable(capped.observation.session_start)).toBe(true);
    const bad = JSON.parse(JSON.stringify(capped));
    bad.observation.session_start = { exemplar_event_ids: [], count: 0, links_complete: true };
    expect(sessionSummaryV1Schema.safeParse(bad).success).toBe(false);
    const bad2 = JSON.parse(JSON.stringify(capped));
    bad2.aggregation.extraction_complete = true;
    expect(sessionSummaryV1Schema.safeParse(bad2).success).toBe(false);
  });
  it("watermark algebra violations are rejected", () => {
    reject((s) => {
      s.input_watermark.matching_activity_count = 99;
      return s;
    });
    reject((s) => {
      s.input_watermark.max_arrival_id = null; // non-empty set
      return s;
    });
  });
  it("truncation-honesty violations are rejected", () => {
    reject((s) => {
      derived(s).critical_moments.total_matching = derived(s).critical_moments.items.length + 5;
      derived(s).critical_moments.truncated = false;
      return s;
    });
    reject((s) => {
      derived(s).actions.by_family.total_families = derived(s).actions.by_family.entries.length + 2;
      derived(s).actions.by_family.truncated = false;
      return s;
    });
  });
});

describe("residual reproducers", () => {
  it("an intervening non-tool row splits a phase run (A -> prompt -> A = two phases)", () => {
    const rows = [row({ tool_name: "Bash" }), row({ activity_type: "prompt.submit", decision: null, tool_name: null, tool_target: null }), row({ tool_name: "Bash" })];
    const d = derived(deriveSessionSummaryV1(env(rows)));
    const desc = d.descriptors as { phases: { families: string[] }[]; total_phases: number };
    expect(desc.total_phases).toBe(2);
    expect(desc.phases.map((p) => p.families[0])).toEqual(["Bash", "Bash"]);
  });
  it("conflict_meta is required and discriminated — missing meta and absent-with-members are invalid", () => {
    const missing = { ...row() } as Record<string, unknown>;
    delete missing.conflict_meta;
    for (const bad of [missing, row({ conflict_meta: { kind: "absent", length: 1, values: ["duration_ms"] } })]) {
      expect(derived(deriveSessionSummaryV1(env([bad]))).invalid_rows.count).toBe(1);
    }
  });
  it("dishonest EvidenceRef (two exemplars, count 1) is rejected", () => {
    const s = JSON.parse(JSON.stringify(deriveSessionSummaryV1(env([row(), row()]))));
    const tc = derived(s).actions.tool_calls;
    tc.count = 1;
    tc.links_complete = false;
    expect(sessionSummaryV1Schema.safeParse(s).success).toBe(false);
  });
  it("understated collection totals (total 0 with one emitted entry) are rejected everywhere", () => {
    const withSub = deriveSessionSummaryV1(env([row(), row({ activity_type: "subagent.lifecycle", subagent_phase: "start", agent_id: "agent-r", decision: null, tool_name: null, tool_target: null })]));
    const muts: ((s: SessionSummaryV1) => void)[] = [
      (s) => {
        derived(s).actions.by_family.total_families = 0;
        derived(s).actions.by_family.truncated = false;
      },
      (s) => {
        derived(s).delegation.total_subagents = 0;
        derived(s).delegation.truncated = false;
      },
      (s) => {
        (derived(s).descriptors as { total_phases: number; truncated: boolean }).total_phases = 0;
        (derived(s).descriptors as { total_phases: number; truncated: boolean }).truncated = false;
      },
    ];
    for (const mut of muts) {
      const s = JSON.parse(JSON.stringify(withSub));
      mut(s);
      expect(sessionSummaryV1Schema.safeParse(s).success).toBe(false);
    }
  });
  it("constructor-forbidden presentation values are rejected (path-shaped target, malformed timestamp)", () => {
    const good = deriveSessionSummaryV1(env([row()]));
    const s1 = JSON.parse(JSON.stringify(good));
    derived(s1).actions.targets_sample = ["/private/secret"];
    expect(sessionSummaryV1Schema.safeParse(s1).success).toBe(false);
    const s2 = JSON.parse(JSON.stringify(good));
    s2.observation.first_activity_observed_at = "yesterday";
    expect(sessionSummaryV1Schema.safeParse(s2).success).toBe(false);
  });
  it("dedup happens on exact targets before basename rendering — same basename stays distinct", () => {
    const rows = [row({ tool_target: "src/a/file.ts" }), row({ tool_target: "lib/b/file.ts" }), row({ tool_target: "src/a/file.ts" })];
    const d = derived(deriveSessionSummaryV1(env(rows)));
    expect(d.actions.targets_sample).toEqual(["file.ts", "file.ts"]); // two distinct exact selections
  });
  it("summary source and test files contain no literal NUL bytes (text, review-inspectable)", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const files = [
      "../src/summary/types.ts",
      "../src/summary/projection.ts",
      "../src/summary/derive.ts",
      "./summary-contract.test.ts",
      "./summary-adversarial.test.ts",
    ];
    for (const f of files) {
      const buf = fs.readFileSync(path.join(__dirname, f));
      expect(buf.includes(0), `${f} must contain no NUL byte`).toBe(false);
    }
  });
});

describe("Final residual — shared safe-basename predicate includes secret detection", () => {
  it("a secret-shaped targets_sample value is schema-INVALID (the exact review reproducer)", () => {
    const s = JSON.parse(JSON.stringify(deriveSessionSummaryV1(env([row()]))));
    derived(s).actions.targets_sample = ["sk-" + "x".repeat(40)];
    expect(sessionSummaryV1Schema.safeParse(s).success).toBe(false);
  });
});
