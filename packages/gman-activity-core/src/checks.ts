// Did the agent check its work after it last changed a file? The one rule every surface
// (the cockpit session page, `gman last`) uses to answer that. Pure and dependency-free so
// any surface can import it, server or browser.

export const COMMAND_CATEGORIES = ["test", "typecheck", "lint", "build", "install", "git", "script", "other", "file"] as const;
export type CommandCategory = (typeof COMMAND_CATEGORIES)[number];

/** The categories that count as checking the work, in the order a sentence names them. */
export const CHECK_CATEGORIES = ["test", "typecheck", "build"] as const;
export type CheckCategory = (typeof CHECK_CATEGORIES)[number];

/** Tools whose call changes a file. */
export const EDIT_TOOLS = ["Edit", "MultiEdit", "Write", "NotebookEdit"] as const;

/** Records carry command categories and exit codes from this normalizer version on. */
export const CHECKS_SINCE_NORMALIZER = "0.2.0";

/** The minimal shape the rule reads. Surfaces map their own records onto it. */
export interface CheckRecord {
  type: string;
  status: string;
  toolName?: string;
  category?: unknown;
  exitCode?: unknown;
  /** Event time; null when the record has none. */
  timeMs: number | null;
}

export interface ChecksResult {
  state: "passed" | "failed" | "none";
  /** passed: the categories that passed; failed: the ones that failed; none: empty. */
  categories: CheckCategory[];
}

const isCategory = (v: unknown): v is CommandCategory => typeof v === "string" && (COMMAND_CATEGORIES as readonly string[]).includes(v);
const isCheck = (v: unknown): v is CheckCategory => typeof v === "string" && (CHECK_CATEGORIES as readonly string[]).includes(v);
const validExit = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255 ? v : undefined);

/** A command category a surface may show, or undefined for anything else. */
export const commandCategory = (v: unknown): CommandCategory | undefined => (isCategory(v) ? v : undefined);
/** An exit code a surface may show (an integer 0-255), or undefined. */
export const exitCode = validExit;

function parseVersion(v: unknown): [number, number, number] | null {
  const m = typeof v === "string" ? /^(\d+)\.(\d+)\.(\d+)/.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** What `recordsChecks` reads from each record of a session. */
export interface VersionedRecord {
  normalizerVersion?: unknown;
  /** tool.command_category, for tool calls. */
  category?: unknown;
}

const atLeastChecksVersion = (p: [number, number, number]): boolean => {
  const since = parseVersion(CHECKS_SINCE_NORMALIZER)!;
  for (let i = 0; i < 3; i++) if (p[i] !== since[i]) return p[i] > since[i];
  return true;
};

/**
 * Whether a session's records carry command categories and exit codes, so a checks claim is fair:
 * - every record that names a normalizer version names CHECKS_SINCE_NORMALIZER or later (and at
 *   least one does), or
 * - any record carries a valid command category. Recorder 0.2.0 records categories while still
 *   stamping normalizer 0.1.0; its sessions with no command at all make no claim.
 * Older sessions, and mixed sessions without a category, make no claim.
 */
export function recordsChecks(records: readonly VersionedRecord[]): boolean {
  if (records.some((r) => isCategory(r.category))) return true;
  let any = false;
  for (const r of records) {
    if (r.normalizerVersion === undefined || r.normalizerVersion === null) continue;
    const p = parseVersion(r.normalizerVersion);
    if (!p || !atLeastChecksVersion(p)) return false;
    any = true;
  }
  return any;
}

/**
 * The checks after the last file edit, or null when the session has no edit (nothing to check).
 *
 * - An edit is an Edit, MultiEdit, Write or NotebookEdit call that succeeded or whose outcome is
 *   unknown (it may still have changed the file). Failed, denied and cancelled edits don't count;
 *   edits without a path do. An edit with no event time is placed last.
 * - After the last edit, the latest result of each check category with a valid exit code counts.
 *   A call whose exit code was dropped (a pipe, a trailing command) neither passes nor fails;
 *   a call with no event time can't be shown to come after the edit and doesn't count.
 * - Any counted result non-zero: failed, naming the categories that failed. Otherwise passed,
 *   naming the categories that passed. Nothing counted: none.
 *
 * Order is event time, then record order, so ties resolve the same way every time.
 */
export function checksAfterLastEdit(records: readonly CheckRecord[]): ChecksResult | null {
  const pos = (r: CheckRecord, i: number): [number, number] => [r.timeMs ?? Infinity, i];
  const after = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
  let lastEdit: [number, number] | null = null;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.type !== "tool.call" || !(EDIT_TOOLS as readonly string[]).includes(r.toolName ?? "")) continue;
    if (r.status !== "success" && r.status !== "unknown") continue;
    const p = pos(r, i);
    if (!lastEdit || after(p, lastEdit)) lastEdit = p;
  }
  if (!lastEdit) return null;
  const latest = new Map<CheckCategory, { p: [number, number]; exit: number }>();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.type !== "tool.call" || r.timeMs === null || !isCheck(r.category)) continue;
    const exit = validExit(r.exitCode);
    if (exit === undefined) continue;
    const p = pos(r, i);
    if (!after(p, lastEdit)) continue;
    const prev = latest.get(r.category);
    if (!prev || after(p, prev.p)) latest.set(r.category, { p, exit });
  }
  if (!latest.size) return { state: "none", categories: [] };
  const failed = CHECK_CATEGORIES.filter((c) => (latest.get(c)?.exit ?? 0) !== 0);
  if (failed.length) return { state: "failed", categories: failed };
  return { state: "passed", categories: CHECK_CATEGORIES.filter((c) => latest.has(c)) };
}

const NOUN: Record<CheckCategory, string> = { test: "tests", typecheck: "typecheck", build: "build" };

function list(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** "untested after the last edit", "tests and build passed after the last edit", "typecheck failed after the last edit". */
export function checksText(r: ChecksResult): string {
  if (r.state === "none") return "untested after the last edit";
  return `${list(r.categories.map((c) => NOUN[c]))} ${r.state} after the last edit`;
}
