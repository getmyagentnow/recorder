import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { ingestCapture } from "../src";
import { PROBE_SAMPLES } from "./helpers";

const meta = { capture_id: "sample-logs", source_kind: "otlp-logs" as const };

describe("claude-code-2.1 otlp-logs adapter", () => {
  it("extracts log records with coerced attributes from the probe sample", () => {
    const raw = fs.readFileSync(path.join(PROBE_SAMPLES, "otel/sample-logs.json"), "utf8");
    const records = ingestCapture(raw, meta);
    const logs = records.filter((r) => r.kind === "otel-log");
    expect(logs.length).toBeGreaterThan(0);
    const names = new Set(logs.map((r: any) => r.event_name));
    expect(names.has("tool_result")).toBe(true);
    expect(names.has("api_request")).toBe(true);
    const result = logs.find((r: any) => r.event_name === "tool_result") as any;
    expect(typeof result.attrs["tool_use_id"]).toBe("string");
    expect(result.time_unix_nano).toBeDefined();
  });

  it("quarantines a body without resourceLogs instead of throwing", () => {
    const records = ingestCapture(JSON.stringify({ ping: true }), meta);
    expect(records).toHaveLength(1);
    expect(records[0].kind).toBe("quarantine");
    expect((records[0] as any).reason).toBe("invalid_shape");
  });

  it("quarantines unparseable input instead of throwing", () => {
    const records = ingestCapture("{not json", meta);
    expect(records[0].kind).toBe("quarantine");
    expect((records[0] as any).reason).toBe("unparseable");
  });
});
