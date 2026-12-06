// Regression: a single journal frame can carry multiple OTLP log records. The finality bucket
// keys records by intrinsic identity (kind:capture_id:record_index), not by frame offset — so two
// records in the same frame + correlation unit are both retained (offset-keying would collapse them,
// dropping e.g. a terminal tool_result that shares a frame with its tool_decision).
import { describe, expect, it } from "vitest";
import { FinalityEngine } from "../src";
import type { JournalRecord } from "../src";

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const cfg = { settlementMs: 1000, abandonmentMs: 60000 };

function otlpRec(eventName: string, attrs: Record<string, unknown>) {
  return { attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) };
}
// One journal frame (one capture_id + one offset) carrying several OTLP log records.
function frame(captureId: string, logRecords: unknown[], atMs: number, offset: number): JournalRecord {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords }] }] };
  return { header: { v: 1, capture_id: captureId, kind: "otlp-logs", original_bytes: 0, truncated: false, at_ms: atMs }, payload: Buffer.from(JSON.stringify(body)), offset, segment: 0 };
}
const typeOf = (i: any) => (i.activity as any).activity_type as string;

describe("same-frame OTLP records are not collapsed by offset", () => {
  it("tool_decision + tool_result in one frame → exactly one finalized tool.call", () => {
    const eng = new FinalityEngine(cfg);
    eng.addJournalRecord(frame("f-tool", [
      otlpRec("tool_decision", { tool_use_id: "t1", tool_name: "Read", decision: "accept", source: "config" }),
      otlpRec("tool_result", { tool_use_id: "t1", tool_name: "Read", success: "true" }),
    ], 1000, 500));
    const out = eng.tick(3000);
    const tools = out.filter((i) => typeOf(i) === "tool.call");
    expect(tools).toHaveLength(1); // the terminal tool_result was not dropped → the tool finalized
    expect((tools[0].activity as any).execution_status).toBe("success");
    // one distinct frame offset, with no duplicate
    expect(tools[0].source_offsets).toEqual([500]);
    expect(new Set(tools[0].source_offsets).size).toBe(tools[0].source_offsets.length);
  });

  it("api_request + assistant_response in one frame → both retained, one llm.request, no gap", () => {
    const eng = new FinalityEngine(cfg);
    eng.addJournalRecord(frame("f-llm", [
      otlpRec("api_request", { request_id: "r1", model: "m" }),
      otlpRec("assistant_response", { request_id: "r1" }),
    ], 1000, 700));
    const out = eng.tick(3000);
    expect(out.filter((i) => typeOf(i) === "llm.request")).toHaveLength(1);
    expect(out.filter((i) => typeOf(i) === "capture.gap")).toHaveLength(0); // response consumed, not orphaned
    expect(out).toHaveLength(1);
    const llm = out.find((i) => typeOf(i) === "llm.request")!;
    expect(llm.source_offsets).toEqual([700]); // both records share the one frame offset
  });

  it("replaying the same multi-record frame is idempotent (no double emit, stable offsets)", () => {
    const mk = () => frame("f-tool", [
      otlpRec("tool_decision", { tool_use_id: "t1", tool_name: "Read", decision: "accept", source: "config" }),
      otlpRec("tool_result", { tool_use_id: "t1", tool_name: "Read", success: "true" }),
    ], 1000, 500);
    const eng = new FinalityEngine(cfg);
    eng.addJournalRecord(mk());
    eng.addJournalRecord(mk()); // exact replay of the same frame before finalization
    const out = eng.tick(3000);
    expect(out.filter((i) => typeOf(i) === "tool.call")).toHaveLength(1); // re-add collapsed by identity
    expect(out[0].source_offsets).toEqual([500]); // still no duplicate offset
  });

  it("exact replay of a finalized frame is not late; only genuinely-new same-bucket evidence counts", () => {
    const mk = () => frame("f-tool", [
      otlpRec("tool_decision", { tool_use_id: "t1", tool_name: "Read", decision: "accept", source: "config" }),
      otlpRec("tool_result", { tool_use_id: "t1", tool_name: "Read", success: "true" }),
    ], 1000, 500);
    const eng = new FinalityEngine(cfg);
    eng.addJournalRecord(mk());
    expect(eng.tick(3000).filter((i) => typeOf(i) === "tool.call")).toHaveLength(1); // finalize tool:S:t1

    // Exact replay of the finalized frame: no second activity and lateRecords stays 0 (those records
    // were already in the bucket — a replay is not late).
    eng.addJournalRecord(mk());
    expect(eng.tick(6000)).toHaveLength(0);
    expect(eng.metrics().lateRecords).toBe(0);

    // A genuinely-NEW record (distinct identity) for the already-finalized bucket counts late once…
    const lateFrame = frame("f-late", [otlpRec("tool_result", { tool_use_id: "t1", tool_name: "Read", success: "true" })], 7000, 999);
    eng.addJournalRecord(lateFrame);
    expect(eng.metrics().lateRecords).toBe(1);
    // …and replaying that late frame is idempotent.
    eng.addJournalRecord(lateFrame);
    expect(eng.metrics().lateRecords).toBe(1);
  });

  it("distinct correlation units in one frame each finalize (offset shared, identities distinct)", () => {
    const eng = new FinalityEngine(cfg);
    eng.addJournalRecord(frame("f-mix", [
      otlpRec("tool_decision", { tool_use_id: "t9", tool_name: "Read", decision: "accept", source: "config" }),
      otlpRec("tool_result", { tool_use_id: "t9", tool_name: "Read", success: "true" }),
      otlpRec("user_prompt", { "prompt.id": "p1" }),
    ], 1000, 900));
    const out = eng.tick(3000);
    expect(out.filter((i) => typeOf(i) === "tool.call")).toHaveLength(1);
    expect(out.filter((i) => typeOf(i) === "prompt.submit")).toHaveLength(1);
    for (const i of out) expect(i.source_offsets).toEqual([900]); // shared frame, deduped
  });
});
