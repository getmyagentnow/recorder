import { describe, expect, it } from "vitest";
import { normalize, type SourceRecord } from "../src";
import { normalizeFullSession } from "./helpers";

const S = "11111111-1111-4111-9111-111111111111";

describe("privacy: metadata-only projection", () => {
  it("full probe session output contains no identifying or content strings", () => {
    const s = normalizeFullSession();
    const text = JSON.stringify(s);
    for (const bad of [
      "@",              // no emails of any kind
      "/Users/",        // no home paths
      "USER",           // sanitized placeholder must have been stripped, not carried
      ".jsonl",         // no transcript path values ("transcript_path" as a stripped-field NAME is expected)
      "/.claude/",
      "probe-ok",       // no Bash command text or output
      "echo ",
      "rm ",
      "SANITIZED",      // stripped attr values must not survive
      "example.com",
    ]) {
      expect(text.includes(bad), `output leaked: ${bad}`).toBe(false);
    }
  });

  it("relativizes file targets against cwd and never emits absolute paths", () => {
    const s = normalizeFullSession();
    const calls = s.activities.filter((a) => a.activity_type === "tool.call" && a.tool?.target);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.tool!.target!.startsWith("/")).toBe(false);
      expect(["relative", "basename_only"]).toContain(c.privacy.paths);
    }
  });

  it("redacts a seeded secret arriving through an allowlisted path field", () => {
    const s = normalize([
      {
        kind: "hook",
        event_name: "PreToolUse",
        payload: {
          session_id: S,
          hook_event_name: "PreToolUse",
          tool_name: "Read",
          tool_use_id: "t-secret",
          tool_input: { file_path: "/w/sk-test12345678901234567890.txt" },
          cwd: "/w",
        },
        received_at_ms: 1,
        capture_id: "hooks",
        record_index: 0,
      } as SourceRecord,
    ]);
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.tool?.target).toBe("[REDACTED]");
    expect(call.privacy.preview_state).toBe("redacted");
    expect(JSON.stringify(s)).not.toContain("sk-test12345");
    expect(s.report.redacted_values).toBeGreaterThanOrEqual(1);
  });

  it("Bash calls carry no command text in any field", () => {
    const s = normalize([
      {
        kind: "hook",
        event_name: "PreToolUse",
        payload: {
          session_id: S,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_use_id: "t-bash",
          tool_input: { command: "curl -H 'Authorization: Bearer abc123def456' https://x" },
          cwd: "/w",
        },
        received_at_ms: 1,
        capture_id: "hooks",
        record_index: 0,
      } as SourceRecord,
    ]);
    const text = JSON.stringify(s);
    expect(text).not.toContain("curl");
    expect(text).not.toContain("Bearer");
    expect(text).not.toContain("abc123def456");
    const call = s.activities.find((a) => a.activity_type === "tool.call")!;
    expect(call.tool?.target).toBeUndefined();
    expect(call.privacy.preview_state).toBe("absent");
    // size metadata is still allowed
    expect(call.tool?.input_bytes).toBeGreaterThan(0);
  });

  it("strips OTel identity attributes and records their names", () => {
    const s = normalizeFullSession();
    const withStripped = s.activities.filter((a) => a.privacy.stripped_fields.length > 0);
    expect(withStripped.length).toBeGreaterThan(0);
    const allStripped = new Set(withStripped.flatMap((a) => a.privacy.stripped_fields));
    expect(allStripped.has("user.email")).toBe(true);
    expect(allStripped.has("organization.id")).toBe(true);
  });
});
