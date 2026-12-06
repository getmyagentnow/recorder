import { describe, expect, it } from "vitest";
import { normalize, type SourceRecord } from "../src";

const S = "11111111-1111-4111-9111-111111111111";

function sessionStart(source: string, idx: number, extra: Record<string, unknown> = {}): SourceRecord {
  return {
    kind: "hook",
    event_name: "SessionStart",
    payload: {
      session_id: S,
      hook_event_name: "SessionStart",
      source,
      cwd: "/w",
      transcript_path: "/home/u/.claude/t.jsonl",
      ...extra,
    },
    received_at_ms: 1770000000000 + idx,
    capture_id: "hooks",
    record_index: idx,
  };
}

describe("SessionStart deduplication (fingerprint, not wall-clock)", () => {
  it("collapses identical duplicate starts and counts them", () => {
    const s = normalize([sessionStart("startup", 0), sessionStart("startup", 1)]);
    const starts = s.activities.filter((a) => a.activity_type === "session.start");
    expect(starts).toHaveLength(1);
    expect(starts[0].session?.duplicates_collapsed).toBe(1);
    expect(s.report.duplicates_collapsed).toBe(1);
  });

  it("does not collapse legitimate distinct starts (different source)", () => {
    const s = normalize([sessionStart("startup", 0), sessionStart("resume", 1)]);
    const starts = s.activities.filter((a) => a.activity_type === "session.start");
    expect(starts).toHaveLength(2);
    expect(s.report.duplicates_collapsed).toBe(0);
  });

  it("is idempotent: re-normalizing the deduped scenario changes nothing", () => {
    const records = [sessionStart("startup", 0), sessionStart("startup", 1), sessionStart("resume", 2)];
    const a = normalize(records);
    const b = normalize(records);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
