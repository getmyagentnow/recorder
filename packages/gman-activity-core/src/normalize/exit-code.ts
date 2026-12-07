// A Bash tool call's exit code, read from the hook payloads Claude Code 2.1
// sends (checked against 2.1.337). Telemetry carries no exit code.
//
//   PostToolUseFailure: `error` starts with "Exit code <n>" whenever the shell
//     ran and exited non-zero. Anything else (a timeout, a spawn failure, a
//     sandbox refusal) has no number, and none is recorded.
//   PostToolUse: the Bash tool only succeeds on exit 0, or on exit 1 from the
//     commands it treats as "no result" (grep, rg, find, diff, test, git diff,
//     git grep). For those it sets `tool_response.returnCodeInterpretation` to
//     one of four fixed messages. A backgrounded or interrupted command has not
//     exited yet, so it gets no code.
//
// Only the integer leaves this module; the error text never does.

const EXIT_LINE = /^Exit code (\d{1,3})(?:\r?\n|$)/;

/** Claude Code's messages for an exit code of 1 that it does not treat as a failure. */
const EXIT_ONE_INTERPRETATIONS = new Set([
  "No matches found",
  "Some directories were inaccessible",
  "Files differ",
  "Condition is false",
]);

function inRange(n: number): number | undefined {
  return Number.isInteger(n) && n >= 0 && n <= 255 ? n : undefined;
}

/** From a PostToolUseFailure payload. */
export function exitCodeFromFailure(payload: Record<string, unknown>): number | undefined {
  const err = payload.error;
  if (typeof err !== "string") return undefined;
  const m = EXIT_LINE.exec(err);
  return m ? inRange(Number(m[1])) : undefined;
}

/** From a PostToolUse payload. */
export function exitCodeFromSuccess(payload: Record<string, unknown>): number | undefined {
  const r = payload.tool_response;
  if (r === null || typeof r !== "object" || Array.isArray(r)) return undefined;
  const resp = r as Record<string, unknown>;
  if (typeof resp.stdout !== "string") return undefined; // not a shell result shape
  if (resp.interrupted === true) return undefined;
  if (resp.backgroundTaskId !== undefined && resp.backgroundTaskId !== null) return undefined;
  const interp = resp.returnCodeInterpretation;
  if (interp === undefined || interp === null || interp === "") return 0;
  return typeof interp === "string" && EXIT_ONE_INTERPRETATIONS.has(interp) ? 1 : undefined;
}

/** The tools whose calls are shell commands. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["Bash"]);
