import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { ingestCapture } from "../src";
import { PROBE_SAMPLES } from "./helpers";

describe("claude-code-2.1 hook-records adapter", () => {
  it("parses every probe hook fixture as a bare payload", () => {
    const dir = path.join(PROBE_SAMPLES, "hooks");
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const raw = fs.readFileSync(path.join(dir, f), "utf8");
      const records = ingestCapture(raw, { capture_id: f, source_kind: "hook-json" });
      expect(records).toHaveLength(1);
      expect(records[0].kind, f).toBe("hook");
      expect((records[0] as any).event_name).toBe(f.replace(".json", ""));
    }
  });

  it("parses the spool wrapper form and captures recv_ms as received_at_ms", () => {
    const line = JSON.stringify({
      recv_ms: 1770000000000,
      argv_event: "PreToolUse",
      input: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Read",
        tool_use_id: "toolu_x",
        tool_input: { file_path: "/tmp/a" },
      },
    });
    const records = ingestCapture(line + "\n", { capture_id: "spool", source_kind: "hook-ndjson" });
    expect(records).toHaveLength(1);
    const r = records[0] as any;
    expect(r.kind).toBe("hook");
    expect(r.received_at_ms).toBe(1770000000000);
    expect(r.payload.tool_use_id).toBe("toolu_x");
  });

  it("quarantines non-object and shapeless entries", () => {
    const records = ingestCapture('[1, {"foo": "bar"}]', {
      capture_id: "bad",
      source_kind: "hook-json",
    });
    expect(records.filter((r) => r.kind === "quarantine")).toHaveLength(2);
  });
});
