// Exit codes come only from hook payloads. The payload shapes here are the ones
// Claude Code 2.1.337 sends (field names and the "Exit code <n>" first line were
// read from a captured session; values are synthetic).
import { describe, expect, it } from "vitest";
import { normalize, type SourceRecord } from "../src";
import { exitCodeFromFailure, exitCodeFromSuccess } from "../src/normalize/exit-code";

const S = "22222222-2222-4222-9222-222222222222";

describe("exitCodeFromFailure", () => {
  it("reads the leading Exit code line", () => {
    expect(exitCodeFromFailure({ error: "Exit code 127\n/bin/bash: line 1: python3: command not found" })).toBe(127);
    expect(exitCodeFromFailure({ error: "Exit code 1\ncat: missing-file.txt: No such file or directory" })).toBe(1);
    expect(exitCodeFromFailure({ error: "Exit code 2" })).toBe(2);
  });
  it("records nothing when the shell never reported a code", () => {
    expect(exitCodeFromFailure({ error: "Command timed out after 2m 0s" })).toBeUndefined();
    expect(exitCodeFromFailure({ error: "Command failed with no output" })).toBeUndefined();
    expect(exitCodeFromFailure({ error: "  Exit code 1" })).toBeUndefined();
    expect(exitCodeFromFailure({ error: "Exit code 999" })).toBeUndefined();
    expect(exitCodeFromFailure({})).toBeUndefined();
    expect(exitCodeFromFailure({ error: 1 })).toBeUndefined();
  });
});

describe("exitCodeFromSuccess", () => {
  const ok = { stdout: "x", stderr: "", interrupted: false, isImage: false, noOutputExpected: false };
  it("is 0 for a plain success", () => {
    expect(exitCodeFromSuccess({ tool_response: ok })).toBe(0);
  });
  it("is 1 for the commands Claude Code treats as 'no result'", () => {
    for (const m of ["No matches found", "Some directories were inaccessible", "Files differ", "Condition is false"]) {
      expect(exitCodeFromSuccess({ tool_response: { ...ok, returnCodeInterpretation: m } })).toBe(1);
    }
  });
  it("records nothing it can't be sure of", () => {
    expect(exitCodeFromSuccess({ tool_response: { ...ok, returnCodeInterpretation: "something new" } })).toBeUndefined();
    expect(exitCodeFromSuccess({ tool_response: { ...ok, interrupted: true } })).toBeUndefined();
    expect(exitCodeFromSuccess({ tool_response: { ...ok, backgroundTaskId: "b1" } })).toBeUndefined();
    expect(exitCodeFromSuccess({ tool_response: { content: [] } })).toBeUndefined();
    expect(exitCodeFromSuccess({ tool_response: "text" })).toBeUndefined();
    expect(exitCodeFromSuccess({})).toBeUndefined();
  });
});

function hook(i: number, payload: Record<string, unknown>): SourceRecord {
  return {
    kind: "hook",
    event_name: String(payload.hook_event_name),
    payload: { session_id: S, cwd: "/w", ...payload },
    received_at_ms: 1_800_000_000_000 + i,
    capture_id: "hooks",
    record_index: i,
  } as SourceRecord;
}

describe("tool.call records", () => {
  const MARK = "zz-command-marker-91c2";
  const ERR = "zz-error-marker-77ab";
  const s = normalize([
    hook(0, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `python3 -c "print('${MARK}')"`, description: MARK } }),
    hook(1, { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: `python3 -c "print('${MARK}')"` }, error: `Exit code 127\n/bin/bash: ${ERR}`, is_interrupt: false, duration_ms: 17 }),
    hook(2, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t2", tool_input: { command: `npm test -- ${MARK}` } }),
    hook(3, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t2", tool_input: { command: `npm test -- ${MARK}` }, tool_response: { stdout: MARK, stderr: "", interrupted: false }, duration_ms: 900 }),
    hook(4, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t3", tool_input: { command: `grep ${MARK} src` } }),
    hook(5, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t3", tool_response: { stdout: "", stderr: "", interrupted: false, returnCodeInterpretation: "No matches found" }, duration_ms: 5 }),
    hook(6, { hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t4", tool_input: { file_path: "/w/a.txt" } }),
    hook(7, { hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t4", tool_response: { stdout: "x" }, duration_ms: 1 }),
  ]);
  const byId = (id: string) => s.activities.find((a) => a.correlation.tool_use_id === id)!;

  it("carries the exit code and category for shell calls", () => {
    expect(byId("t1").tool).toMatchObject({ exit_code: 127, command_category: "script", error_kind: "tool_error" });
    expect(byId("t2").tool).toMatchObject({ exit_code: 0, command_category: "test" });
    expect(byId("t3").tool).toMatchObject({ exit_code: 1, command_category: "file" });
    expect(byId("t3").execution_status).toBe("success");
  });

  it("adds neither field to other tools", () => {
    expect(byId("t4").tool!.exit_code).toBeUndefined();
    expect(byId("t4").tool!.command_category).toBeUndefined();
  });

  it("never emits command text, descriptions, output or error text", () => {
    const text = JSON.stringify(s);
    for (const bad of [MARK, ERR, "python3", "npm test", "command not found", "Exit code"]) {
      expect(text.includes(bad), `leaked: ${bad}`).toBe(false);
    }
  });

  it("drops an exit code of 0 when telemetry says the call failed", () => {
    const otel = {
      kind: "otel-log",
      event_name: "tool_result",
      attrs: { "session.id": S, "event.name": "tool_result", tool_name: "Bash", tool_use_id: "c1", success: "false", duration_ms: "4" },
      time_unix_nano: "1800000000000000000",
      capture_id: "otel",
      record_index: 0,
    } as unknown as SourceRecord;
    const c = normalize([
      hook(0, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "c1", tool_input: { command: "ls" } }),
      hook(1, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "c1", tool_response: { stdout: "", stderr: "", interrupted: false }, duration_ms: 4 }),
      otel,
    ]);
    const a = c.activities.find((x) => x.correlation.tool_use_id === "c1")!;
    expect(a.execution_status).toBe("failure");
    expect(a.tool!.exit_code).toBeUndefined();
    expect(a.tool!.command_category).toBe("file");
  });

  it("flags duplicate post hooks that disagree on the exit code", () => {
    const d = normalize([
      hook(0, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "d1", tool_input: { command: "make" } }),
      hook(1, { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "d1", error: "Exit code 2", is_interrupt: false, duration_ms: 3 }),
      hook(2, { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "d1", error: "Exit code 1", is_interrupt: false, duration_ms: 3 }),
    ]);
    const a = d.activities.find((x) => x.correlation.tool_use_id === "d1")!;
    expect(a.normalization_status).toBe("partial");
    expect(a.provenance.conflict_fields).toEqual(["exit_code"]);
  });

  it("keeps the exit code only when it is the status of the categorized command", () => {
    let i = 0;
    const call = (id: string, command: string, post: Record<string, unknown>) => [
      hook(i++, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: id, tool_input: { command } }),
      hook(i++, { tool_name: "Bash", tool_use_id: id, duration_ms: 5, ...post }),
    ];
    const ok = { hook_event_name: "PostToolUse", tool_response: { stdout: "", stderr: "", interrupted: false } };
    const failed = (n: number) => ({ hook_event_name: "PostToolUseFailure", error: `Exit code ${n}`, is_interrupt: false });
    const n = normalize([
      ...call("p1", "npm test 2>&1 | tail -20", ok),
      ...call("p2", "cd app && npm test", failed(1)),
      ...call("p3", "npm test && echo done", failed(1)),
      ...call("p4", "npm test; echo done", ok),
      ...call("p5", "git commit -F - <<'EOF'\nnpm test\nEOF", failed(1)),
    ]);
    const tool = (id: string) => n.activities.find((x) => x.correlation.tool_use_id === id)!.tool!;
    expect(tool("p1")).toMatchObject({ command_category: "test" });
    expect(tool("p1").exit_code).toBeUndefined();
    expect(tool("p2")).toMatchObject({ command_category: "test", exit_code: 1 });
    expect(tool("p3").exit_code).toBeUndefined();
    expect(tool("p4").exit_code).toBeUndefined();
    expect(tool("p5")).toMatchObject({ command_category: "git", exit_code: 1 });
  });
});
