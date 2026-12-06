// Bounded disposition audit: read-only re-derivation of the six dispositions + correlation
// quality over the retained journal window, capped by whole units (never splitting a pair).
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendRecord, gcJournalSegments } from "../src";
import { ingestCapture, normalizeAll, type SourceRecord } from "@gman-ai/activity-core";
import { auditDispositions } from "../src/status/disposition-audit";
import { assembleDoctor, renderDoctor } from "../src/status/doctor";
import { resolvePaths } from "../src/config";
import { readFrom, zeroCursor } from "../src/journal/reader";

let dir: string, journal: string, seq = 0;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-audit-")); journal = path.join(dir, "journal", "records.log"); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const NS = "0123456789abcdef";
const ONE_PER_SEG = { maxSegmentBytes: 1 };
function otel(session: string, eventName: string, attrs: Record<string, unknown>, opts?: Record<string, unknown>) {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": session, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
  appendRecord(journal, NS, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs: 1000 + seq++, ...opts });
}
function hook(session: string, obj: Record<string, unknown>, opts?: Record<string, unknown>) {
  appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify({ session_id: session, ...obj })), { originalBytes: 0, truncated: false, atMs: 1000 + seq++, ...opts });
}
function badJson(opts?: Record<string, unknown>) { // → quarantine (unparseable) → malformed
  appendRecord(journal, NS, "otlp-logs", Buffer.from("{not valid json"), { originalBytes: 0, truncated: false, atMs: 1000 + seq++, ...opts });
}
// An OTLP span that carries only the gen_ai.tool.call.id fallback (no tool_use_id).
function span(session: string, toolCallId: string, opts?: Record<string, unknown>) {
  const body = { resourceSpans: [{ scopeSpans: [{ spans: [{ name: "claude_code.tool", traceId: "aa", spanId: `bb${seq}`, attributes: [{ key: "session.id", value: { stringValue: session } }, { key: "gen_ai.tool.call.id", value: { stringValue: toolCallId } }] }] }] }] };
  appendRecord(journal, NS, "otlp-traces", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs: 1000 + seq++, ...opts });
}
function toolHooks(session: string, tid: string, opts?: Record<string, unknown>) {
  hook(session, { hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: tid, tool_input: {}, cwd: "/w" }, opts);
  hook(session, { hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: tid, tool_input: {}, duration_ms: 2, cwd: "/w" }, opts);
}
// Reconstruct the source records the audit would see (for an independent normalizeAll cross-check).
function sourceRecordsFromJournal(): SourceRecord[] {
  const out: SourceRecord[] = [];
  for (const jr of readFrom(journal, zeroCursor()).records) {
    out.push(...ingestCapture(jr.payload, { capture_id: jr.header.capture_id, source_kind: jr.header.kind === "hook" ? "hook-json" : jr.header.kind }));
  }
  return out;
}

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";

describe("audit re-derives the six dispositions + correlation quality over the retained journal", () => {
  it("matches a direct normalizeAll of the same reconstructed records", () => {
    otel(S, "api_request", { request_id: "r1", model: "m" });                       // mapped
    otel(S, "assistant_response", { request_id: "r1" });                             // auxiliary_joined
    otel(S, "mcp_server_connection", { status: "connected" });                       // operational
    otel(S, "hook_registered", {});                                                  // meta_ignored
    otel(S, "some_unknown_event", {});                                               // unsupported
    hook(S, { hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: {}, cwd: "/w" }); // mapped (tool group)
    hook(S, { hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: {}, duration_ms: 2, cwd: "/w" });
    badJson();                                                                        // malformed

    const audit = auditDispositions(journal);
    expect(audit.scope).toBe("retained_window");
    expect(audit.approximate).toBe(false);

    // Independent cross-check: aggregate a plain normalizeAll of the same records.
    const expected = { mapped: 0, auxiliary_joined: 0, operational: 0, meta_ignored: 0, unsupported: 0, malformed: 0 };
    const eq = { incomplete: 0, ambiguous: 0, uncheckable: 0 };
    for (const s of normalizeAll(sourceRecordsFromJournal()).sessions) {
      for (const k of Object.keys(expected) as (keyof typeof expected)[]) expected[k] += s.report.dispositions[k];
      for (const k of Object.keys(eq) as (keyof typeof eq)[]) eq[k] += s.report.correlation_quality[k];
    }
    expect(audit.dispositions).toEqual(expected);
    expect(audit.correlation_quality).toEqual(eq);
    // And the concrete expected shape for this fixture:
    expect(audit.dispositions).toEqual({ mapped: 3, auxiliary_joined: 1, operational: 1, meta_ignored: 1, unsupported: 1, malformed: 1 });
  });

  it("is pure/idempotent — two audits over the same journal agree", () => {
    otel(S, "api_request", { request_id: "r1", model: "m" });
    otel(S, "assistant_response", { request_id: "r1" });
    expect(auditDispositions(journal)).toEqual(auditDispositions(journal));
  });
});

describe("retained-window scope + uncheckable (a GC'd request must not read as incomplete)", () => {
  it("excludes records whose journal segment has been GC'd", () => {
    otel(S, "api_request", { request_id: "r1", model: "m" }, ONE_PER_SEG);      // seg 0
    otel(S, "hook_registered", {}, ONE_PER_SEG);                                 // seg 1
    otel(S, "hook_registered", {}, ONE_PER_SEG);                                 // seg 2 (active)
    const before = auditDispositions(journal);
    expect(before.dispositions.mapped).toBe(1);
    expect(before.dispositions.meta_ignored).toBe(2);

    gcJournalSegments(journal, { maxAgeMs: 1, now: () => 9e15, minSafeSegment: 1 }); // retire seg 0 (the request)
    const after = auditDispositions(journal);
    expect(after.dispositions.mapped).toBe(0);       // the api_request segment is gone
    expect(after.dispositions.meta_ignored).toBe(2); // retained window only
  });

  it("a retained response whose api_request was GC'd is unsupported + uncheckable (not incomplete)", () => {
    otel(S, "api_request", { request_id: "r1", model: "m" }, ONE_PER_SEG); // seg 0 (GC'd)
    otel(S, "assistant_response", { request_id: "r1" }, ONE_PER_SEG);       // seg 1 (retained)

    gcJournalSegments(journal, { maxAgeMs: 1, now: () => 9e15, minSafeSegment: 1 }); // retire seg 0
    const audit = auditDispositions(journal);
    expect(audit.dispositions.unsupported).toBe(1);       // the response is unmatched in the retained window
    expect(audit.correlation_quality.uncheckable).toBe(1); // truncation is known (boundary past origin)
    expect(audit.correlation_quality.incomplete).toBe(0);  // must not be mistaken for proven-complete-and-missing
  });

  it("a missing request with complete retained history (origin retained) is incomplete, not uncheckable", () => {
    otel(S, "assistant_response", { request_id: "rX" }); // no api_request ever; nothing GC'd → boundary 0
    const audit = auditDispositions(journal);
    expect(audit.dispositions.unsupported).toBe(1);
    expect(audit.correlation_quality.incomplete).toBe(1);
    expect(audit.correlation_quality.uncheckable).toBe(0);
  });
});

describe("cap is measured in whole correlation units — heavy session is not excluded wholesale", () => {
  it("one session with more independent pairs than the cap audits exactly the allowed number of pairs", () => {
    const PAIRS = 5;
    for (let i = 0; i < PAIRS; i++) {
      otel(S, "api_request", { request_id: `r${i}`, model: "m" }); // all in ONE session
      otel(S, "assistant_response", { request_id: `r${i}` });
    }
    const audit = auditDispositions(journal, 3); // cap = 3 units (< 5 independent pairs)
    expect(audit.unitsAudited).toBe(3);
    expect(audit.unitsExcluded).toBe(2);
    expect(audit.approximate).toBe(true);
    // Exactly 3 complete pairs audited from the single heavy session (not excluded wholesale):
    expect(audit.dispositions.mapped).toBe(3);          // 3 api_requests
    expect(audit.dispositions.auxiliary_joined).toBe(3); // 3 matched responses
    expect(audit.dispositions.unsupported).toBe(0);      // no pair was split
    // Read cost reflects the full retained journal (10 records), audited cost only the admitted units.
    expect(audit.recordsRead).toBe(PAIRS * 2);
    expect(audit.recordsAudited).toBe(6);
    expect(audit.recordsExcluded).toBe(4);
  });

  it("under the cap, every pair is audited (approximate=false)", () => {
    for (let i = 0; i < 3; i++) {
      otel(S, "api_request", { request_id: `r${i}`, model: "m" });
      otel(S, "assistant_response", { request_id: `r${i}` });
    }
    const audit = auditDispositions(journal, 20_000);
    expect(audit.approximate).toBe(false);
    expect(audit.dispositions.auxiliary_joined).toBe(3);
  });
});

describe("span gen_ai.tool.call.id fallback joins its tool unit (no correlation-key drift)", () => {
  it("a hook tool_use_id=t1 and a span with only gen_ai.tool.call.id=t1 form one unit; audit == direct normalization", () => {
    toolHooks(S, "t1");        // PreToolUse + PostToolUse, tool_use_id=t1
    span(S, "t1");             // span carrying ONLY gen_ai.tool.call.id=t1

    // Direct normalization of the same records is the source of truth.
    const expected = { mapped: 0, auxiliary_joined: 0, operational: 0, meta_ignored: 0, unsupported: 0, malformed: 0 };
    for (const s of normalizeAll(sourceRecordsFromJournal()).sessions)
      for (const k of Object.keys(expected) as (keyof typeof expected)[]) expected[k] += s.report.dispositions[k];

    const audit = auditDispositions(journal);
    expect(audit.dispositions).toEqual(expected);
    expect(audit.dispositions.unsupported).toBe(0); // the span is not split off as an orphan
    expect(audit.unitsAudited).toBe(1);             // one tool unit, not a tool unit + a singleton span
  });

  it("the cap admits or excludes the whole tool group (span included) atomically", () => {
    const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    toolHooks(A, "tA"); span(A, "tA"); // group A: 3 records (2 hooks + span)
    toolHooks(B, "tB"); span(B, "tB"); // group B: 3 records

    const audit = auditDispositions(journal, 1); // cap = 1 unit → one group in, one group out
    expect(audit.unitsAudited).toBe(1);
    expect(audit.unitsExcluded).toBe(1);
    expect(audit.approximate).toBe(true);
    // Each group moves as a whole of 3 records — the span never separates from its hooks at the cap.
    expect(audit.recordsAudited).toBe(3);
    expect(audit.recordsExcluded).toBe(3);
  });
});

describe("doctor surfaces the audit", () => {
  it("assembleDoctor includes the retained-window dispositions and renderDoctor prints them", () => {
    const jr = resolvePaths(dir).journal;
    fs.mkdirSync(path.dirname(jr), { recursive: true });
    const j2 = jr;
    appendRecord(j2, NS, "otlp-logs", Buffer.from(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [{ key: "session.id", value: { stringValue: S } }, { key: "event.name", value: { stringValue: "mcp_server_connection" } }] }] }] }] })), { originalBytes: 0, truncated: false, atMs: 1000 });
    const report = assembleDoctor(resolvePaths(dir), { retentionHours: 24, expectReceiver: false, now: 1_000_000 });
    expect(report.dispositions.dispositions.operational).toBe(1);
    expect(report.dispositions.scope).toBe("retained_window");
    expect(renderDoctor(report)).toContain("dispositions");
  });
});
