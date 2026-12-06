// Review blocking #5: shuffled input ordering must produce byte-identical
// output, including event_ids.
import { describe, expect, it } from "vitest";
import { ingestAll, loadSessionCaptures } from "./helpers";
import { normalizeAll } from "../src";

/** Deterministic PRNG so the "shuffle" itself is reproducible in CI. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(arr: T[], rand: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

describe("determinism", () => {
  it("double run over identical input is byte-identical", () => {
    const records = ingestAll(loadSessionCaptures());
    const a = JSON.stringify(normalizeAll(records));
    const b = JSON.stringify(normalizeAll(records));
    expect(a).toBe(b);
  });

  it("shuffled capture order and shuffled record order produce identical output", () => {
    const baseline = JSON.stringify(normalizeAll(ingestAll(loadSessionCaptures())));
    const rand = mulberry32(42);
    for (let round = 0; round < 3; round++) {
      const captures = shuffle(loadSessionCaptures(), rand);
      const records = shuffle(ingestAll(captures), rand);
      expect(JSON.stringify(normalizeAll(records))).toBe(baseline);
    }
  });

  it("event_ids are stable across reordering", () => {
    const records = ingestAll(loadSessionCaptures());
    const ids = (batch: ReturnType<typeof normalizeAll>) =>
      batch.sessions.flatMap((s) => s.activities.map((a) => a.event_id)).sort();
    expect(ids(normalizeAll(records))).toEqual(ids(normalizeAll([...records].reverse())));
  });
});
