import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checksAfterLastEdit,
  checksText,
  commandCategory,
  exitCode,
  recordsChecks,
  type CheckRecord,
} from "../src/checks";
import { NORMALIZER_VERSION } from "../src/schema/activity";

const edit = (t: number | null, status = "success", toolName = "Edit"): CheckRecord => ({ type: "tool.call", status, toolName, timeMs: t });
const run = (t: number | null, category: unknown, exit?: unknown, status = "success"): CheckRecord => ({
  type: "tool.call",
  status,
  toolName: "Bash",
  category,
  exitCode: exit,
  timeMs: t,
});

const cases: [string, CheckRecord[], string | null][] = [
  ["no edits: no claim", [run(1, "test", 0)], null],
  ["edits only (no commands): untested", [edit(1), edit(2, "success", "Write")], "untested after the last edit"],
  ["a test that passed after the last edit", [edit(1), run(2, "test", 0)], "tests passed after the last edit"],
  ["a check before the last edit doesn't count", [edit(1), run(2, "test", 0), edit(3)], "untested after the last edit"],
  ["an edit with unknown outcome counts as an edit", [run(1, "test", 0), edit(2, "unknown")], "untested after the last edit"],
  ["failed, denied and cancelled edits don't count", [edit(1), run(2, "test", 0), edit(3, "failure"), edit(4, "denied"), edit(5, "cancelled")], "tests passed after the last edit"],
  ["an edit without a path still counts", [edit(1, "success", "MultiEdit"), run(2, "build", 0)], "build passed after the last edit"],
  ["the latest result per category decides", [edit(1), run(2, "test", 1, "failure"), run(3, "test", 0)], "tests passed after the last edit"],
  ["a later failure of the same category wins", [edit(1), run(2, "test", 0), run(3, "test", 1, "failure")], "tests failed after the last edit"],
  ["test failed, then build passed: failed", [edit(1), run(2, "test", 1, "failure"), run(3, "build", 0)], "tests failed after the last edit"],
  ["every category that passed is named", [edit(1), run(2, "build", 0), run(3, "typecheck", 0), run(4, "test", 0)], "tests, typecheck and build passed after the last edit"],
  ["every category that failed is named", [edit(1), run(2, "build", 2, "failure"), run(3, "test", 1, "failure")], "tests and build failed after the last edit"],
  ["a dropped exit code neither passes nor fails", [edit(1), run(2, "test")], "untested after the last edit"],
  ["a dropped exit code doesn't hide an earlier result", [edit(1), run(2, "test", 0), run(3, "test")], "tests passed after the last edit"],
  ["lint, git and scripts aren't checks", [edit(1), run(2, "lint", 0), run(3, "script", 0), run(4, "git", 0)], "untested after the last edit"],
  ["an invalid category or exit code is absent", [edit(1), run(2, "rm -rf", 0), run(3, "test", 999), run(4, "test", 1.5), run(5, "test", "0")], "untested after the last edit"],
  ["a check with no event time doesn't count", [edit(1), run(null, "test", 0)], "untested after the last edit"],
  ["an edit with no event time is placed last", [edit(null), run(5, "test", 0)], "untested after the last edit"],
  ["a tie with the last edit resolves by record order (check after)", [edit(5), run(5, "test", 0)], "tests passed after the last edit"],
  ["a tie with the last edit resolves by record order (check before)", [run(5, "test", 0), edit(5)], "untested after the last edit"],
  ["ties within a category resolve by record order", [edit(1), run(5, "test", 0), run(5, "test", 1, "failure")], "tests failed after the last edit"],
];

describe("checksAfterLastEdit", () => {
  for (const [name, records, want] of cases) {
    it(name, () => {
      const r = checksAfterLastEdit(records);
      expect(r === null ? null : checksText(r)).toBe(want);
    });
  }
  it("is deterministic over the same records", () => {
    const records = [edit(1), run(2, "test", 0), run(2, "build", 1, "failure")];
    expect(checksAfterLastEdit(records)).toEqual(checksAfterLastEdit([...records]));
  });
});

describe("recordsChecks", () => {
  const v = (...versions: unknown[]) => versions.map((normalizerVersion) => ({ normalizerVersion }));
  it("normalizer 0.2.0 and later record checks; older, mixed and unversioned sessions don't", () => {
    expect(recordsChecks(v("0.2.0", "0.2.0"))).toBe(true);
    expect(recordsChecks(v("0.10.0"))).toBe(true);
    expect(recordsChecks(v("1.0.0", undefined))).toBe(true);
    expect(recordsChecks(v("0.1.0"))).toBe(false);
    expect(recordsChecks(v("0.2.0", "0.1.0"))).toBe(false);
    expect(recordsChecks(v(undefined, null))).toBe(false);
    expect(recordsChecks(v("x.y"))).toBe(false);
    expect(recordsChecks([])).toBe(false);
  });
  it("any valid command category also counts (recorder 0.2.0 stamps normalizer 0.1.0)", () => {
    expect(recordsChecks([{ normalizerVersion: "0.1.0" }, { normalizerVersion: "0.1.0", category: "file" }])).toBe(true);
    expect(recordsChecks([{ category: "test" }])).toBe(true);
    expect(recordsChecks([{ normalizerVersion: "0.1.0", category: "not-a-category" }])).toBe(false);
    expect(recordsChecks([{ normalizerVersion: "0.1.0" }, { normalizerVersion: "0.1.0" }])).toBe(false);
  });
  it("the current normalizer records checks", () => {
    expect(recordsChecks(v(NORMALIZER_VERSION))).toBe(true);
  });
});

describe("display validation", () => {
  it("only known categories and integer exit codes 0-255 pass through", () => {
    expect(commandCategory("test")).toBe("test");
    expect(commandCategory("\u001b[31mtest")).toBeUndefined();
    expect(exitCode(127)).toBe(127);
    expect(exitCode(256)).toBeUndefined();
    expect(exitCode(-1)).toBeUndefined();
  });
});

describe("checks.ts stays dependency-free", () => {
  it("imports nothing, so any surface (a browser bundle included) can use it", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "checks.ts"), "utf8");
    expect(/^\s*import\b/m.test(src)).toBe(false);
    expect(/\brequire\s*\(/.test(src)).toBe(false);
    expect(/\bimport\s*\(/.test(src)).toBe(false);
  });
});
