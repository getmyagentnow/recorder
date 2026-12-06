import { describe, expect, it } from "vitest";
import { agentActivitySchema } from "../src";
import { normalizeFullSession } from "./helpers";

describe("canonical schema round-trip", () => {
  it("every emitted activity validates against the strict zod schema", () => {
    const s = normalizeFullSession();
    expect(s.activities.length).toBeGreaterThan(0);
    for (const a of s.activities) {
      const res = agentActivitySchema.safeParse(a);
      expect(res.success, `invalid activity ${a.event_id} (${a.activity_type}): ${JSON.stringify(res.success ? "" : res.error.issues)}`).toBe(true);
    }
  });

  it("all activities declare metadata_only content scope", () => {
    const s = normalizeFullSession();
    for (const a of s.activities) expect(a.content_scope).toBe("metadata_only");
  });

  it("sequence carries the source ordinal (number|null), never the array index", () => {
    const s = normalizeFullSession();

    // Every sequence is either an available non-negative integer or null —
    // never fabricated to match the array position.
    for (const a of s.activities) {
      if (a.sequence !== null) {
        expect(Number.isInteger(a.sequence)).toBe(true);
        expect(a.sequence).toBeGreaterThanOrEqual(0);
      }
    }

    // It is not the dense array order: at least one activity's sequence differs
    // from its index (the old contract overwrote every sequence with its index).
    const anyOffIndex = s.activities.some((a, i) => a.sequence !== i);
    expect(anyOffIndex).toBe(true);

    // Both states genuinely occur in the probe: otel-derived activities carry a
    // numeric source ordinal; hook-only activities carry null.
    const otel = s.activities.filter((a) => a.provenance.otel && !a.provenance.hook);
    const hookOnly = s.activities.filter((a) => a.provenance.hook && !a.provenance.otel);
    expect(otel.some((a) => typeof a.sequence === "number")).toBe(true);
    expect(hookOnly.some((a) => a.sequence === null)).toBe(true);
    // A hook-only activity (e.g. session.start) never gets a fabricated ordinal.
    expect(hookOnly.every((a) => a.sequence === null)).toBe(true);
  });
});
