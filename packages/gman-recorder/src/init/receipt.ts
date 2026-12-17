// `gman last`: the receipt for one session, built from the local sink's
// stripped gman.activity.v1 records (the same files `gman open` reads).
import { summarize, timeOf, byTime } from "./viewer.ts";
import { checksAfterLastEdit, checksText, commandCategory, exitCode, recordsChecks, type ChecksResult } from "../../../gman-activity-core/src/checks.ts";
import { RISK_FLAGS, riskFlagsOf, riskText, type RiskFlag } from "../../../gman-activity-core/src/risk.ts";

const WRITE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob"]);
/** Newest activity younger than this: the session is treated as still going. */
const RECORDING_WINDOW_MS = 30_000;
const LIST_CAP = 6;
/** The normalizer's stand-in for a path it removed; never a real file name. */
const REDACTED = "[REDACTED]";

export interface Problem {
  at: string | null;
  tool: string;
  target?: string;
  /** failed, timed out (failures); interrupted, denied, cancelled (stopped) */
  outcome: string;
  duration_ms?: number;
  /** Bash only, from 0.2.0 records: what kind of command ran, and its exit status when it describes that command. */
  category?: string;
  exit_code?: number;
}

/** Something worth a look before merging. The same flag on the same target is one entry. */
export interface Review {
  flag: RiskFlag;
  /** The file, for edits. Shell commands have none: their text isn't recorded. */
  target?: string;
  at: string | null;
  times: number;
  /** "failed" when every one of those calls failed; "unknown" when none is known to have run and some might have. */
  outcome: "ran" | "failed" | "unknown";
}

export interface Receipt {
  session_id: string;
  provider_session_id: string | null;
  state: "done" | "recording" | "start_only";
  started_at: string | null;
  last_at: string | null;
  elapsed_ms: number | null;
  cost_usd: number;
  tool_calls: number;
  /** Most serious kind first, then by time. Calls that were denied or cancelled never ran, so they aren't here. */
  review: Review[];
  /** Calls that ran and went wrong. */
  failed: Problem[];
  /** Calls that never finished: interrupted, denied or cancelled. */
  stopped: Problem[];
  changed: { file: string; verb: "edited" | "written" }[];
  /** File edits whose path the record doesn't carry (removed by the privacy filter, or never sent). */
  unnamed_edits: number;
  read: string[];
  searched: string[];
  model: { calls: number; models: string[]; total_input_tokens: number; cache_read_tokens: number; output_tokens: number };
  subagents: { type: string; duration_ms?: number; tool_calls?: number }[];
  prompted: boolean;
  /** Tests, typecheck or build after the last edit. Null for sessions recorded before 0.2.0, and for sessions with no file edit. */
  checks: ChecksResult | null;
}

const realPath = (t: unknown): t is string => typeof t === "string" && t !== "" && t !== REDACTED;

function problemOf(a: any): { kind: "failed" | "stopped"; outcome: string } | null {
  switch (a.execution_status) {
    case "failure":
      return a.tool?.error_kind === "interrupt" ? { kind: "stopped", outcome: "interrupted" } : { kind: "failed", outcome: "failed" };
    case "timeout":
      return { kind: "failed", outcome: "timed out" };
    case "denied":
    case "cancelled":
      return { kind: "stopped", outcome: a.execution_status };
    default:
      return null;
  }
}

export function buildReceipt(sessionId: string, acts: any[], now = Date.now()): Receipt {
  const summary = summarize(sessionId, acts);
  const failed: Problem[] = [];
  const stopped: Problem[] = [];
  const review: Review[] = [];
  const changed: Receipt["changed"] = [];
  let unnamedEdits = 0;
  const read: string[] = [];
  const searched: string[] = [];
  const models: string[] = [];
  const subagents: Receipt["subagents"] = [];
  const lifecycleStarts: string[] = [];
  const sorted = [...acts].sort(byTime);
  for (const a of sorted) {
    const t = a?.activity_type;
    if (t === "tool.call" && a.tool?.name) {
      const name: string = a.tool.name;
      const target = a.tool.target;
      const problem = problemOf(a);
      if (a.execution_status !== "denied" && a.execution_status !== "cancelled") {
        // Without telemetry, a call that was refused and one that never reported back look the same.
        const outcome = problem ? "failed" : a.execution_status === "unknown" ? "unknown" : "ran";
        for (const flag of riskFlagsOf(a.tool.flags)) {
          const file = realPath(target) ? target : undefined;
          const same = review.find((x) => x.flag === flag && x.target === file);
          if (same) {
            same.times++;
            if (same.outcome !== "ran" && outcome !== "failed") same.outcome = outcome;
          } else review.push({ flag, ...(file ? { target: file } : {}), at: timeOf(a), times: 1, outcome });
        }
      }
      if (problem) {
        (problem.kind === "failed" ? failed : stopped).push({
          at: timeOf(a),
          tool: name,
          ...(target ? { target } : {}),
          outcome: problem.outcome,
          ...(a.tool.duration_ms != null ? { duration_ms: a.tool.duration_ms } : {}),
          ...(commandCategory(a.tool.command_category) ? { category: commandCategory(a.tool.command_category) } : {}),
          ...(exitCode(a.tool.exit_code) !== undefined ? { exit_code: exitCode(a.tool.exit_code) } : {}),
        });
      } else if (WRITE_TOOLS.has(name)) {
        if (!realPath(target)) unnamedEdits++;
        else if (!changed.some((c) => c.file === target)) changed.push({ file: target, verb: name === "Write" ? "written" : "edited" });
      } else if (realPath(target) && name === "Read") {
        if (!read.includes(target)) read.push(target);
      } else if (realPath(target) && SEARCH_TOOLS.has(name)) {
        if (!searched.includes(target)) searched.push(target);
      }
    }
    if (t === "llm.request" && a.llm?.model && !models.includes(a.llm.model)) models.push(a.llm.model);
    if (t === "subagent.summary") subagents.push({ type: a.subagent?.agent_type ?? "subagent", ...(a.subagent?.duration_ms != null ? { duration_ms: a.subagent.duration_ms } : {}), ...(a.subagent?.total_tool_uses != null ? { tool_calls: a.subagent.total_tool_uses } : {}) });
    if (t === "subagent.lifecycle" && a.subagent?.phase === "start") lifecycleStarts.push(a.subagent?.agent_type ?? "subagent");
  }
  review.sort((x, y) => RISK_FLAGS.indexOf(x.flag) - RISK_FLAGS.indexOf(y.flag)); // stable: time order within a flag
  // Subagents that ended without a summary still count, by their start.
  for (const s of subagents) {
    const i = lifecycleStarts.indexOf(s.type);
    if (i >= 0) lifecycleStarts.splice(i, 1);
  }
  for (const type of lifecycleStarts) subagents.push({ type });

  const checks = recordsChecks(acts.map((a) => ({ normalizerVersion: a?.provenance?.normalizer_version, category: a?.tool?.command_category })))
    ? checksAfterLastEdit(
        sorted.map((a) => {
          const t = Date.parse(timeOf(a) ?? "");
          return { type: a?.activity_type, status: a?.execution_status, toolName: a?.tool?.name, category: a?.tool?.command_category, exitCode: a?.tool?.exit_code, timeMs: Number.isFinite(t) ? t : null };
        }),
      )
    : null;

  const first = summary.first_at ? Date.parse(summary.first_at) : NaN;
  const last = summary.last_at ? Date.parse(summary.last_at) : NaN;
  const startOnly = summary.tool_calls === 0 && summary.llm_requests === 0;
  const recording = Number.isFinite(last) && now - last < RECORDING_WINDOW_MS;
  return {
    session_id: sessionId,
    provider_session_id: summary.provider_session_id,
    state: recording ? "recording" : startOnly ? "start_only" : "done",
    started_at: summary.first_at,
    last_at: summary.last_at,
    elapsed_ms: Number.isFinite(first) && Number.isFinite(last) ? last - first : null,
    cost_usd: summary.cost_usd,
    tool_calls: summary.tool_calls,
    review,
    failed,
    stopped,
    changed,
    unnamed_edits: unnamedEdits,
    read,
    searched,
    model: { calls: summary.llm_requests, models, total_input_tokens: summary.total_input_tokens, cache_read_tokens: summary.cache_read_tokens, output_tokens: summary.output_tokens },
    subagents,
    prompted: (summary.by_type["prompt.submit"] ?? 0) > 0,
    checks,
  };
}

// ---------- formatting ----------

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n: number) => String(n).padStart(2, "0");
/** Local clock time, HH:MM[:SS]. */
export const clock = (iso: string | null, sec = true): string => {
  if (!iso) return "--:--";
  const d = new Date(iso);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}${sec ? ":" + p2(d.getSeconds()) : ""}`;
};
const day = (iso: string | null): string => {
  if (!iso) return "";
  const d = new Date(iso);
  return `${MON[d.getMonth()]} ${d.getDate()} ${clock(iso, false)}`;
};
const elapsed = (ms: number | null): string => {
  if (ms == null || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} m`;
  return `${Math.floor(m / 60)} h ${m % 60} m`;
};
const money = (usd: number): string => "$" + (usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2));
const tokens = (n: number): string => (n < 1000 ? String(n) : n < 100_000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : Math.round(n / 1000) + "k");
const ms = (n?: number) => (n == null ? "" : n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`);
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** claude-haiku-5-5 → Haiku 5.5; anything else unchanged. */
export function modelName(m: string): string {
  const x = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(m);
  if (!x) return m;
  return x[1][0].toUpperCase() + x[1].slice(1) + " " + x[2] + (x[3] ? "." + x[3] : "");
}

function capped<T>(items: T[]): { shown: T[]; more: number } {
  return items.length > LIST_CAP ? { shown: items.slice(0, LIST_CAP), more: items.length - LIST_CAP } : { shown: items, more: 0 };
}
function capList(items: string[], sep = ", "): string {
  const { shown, more } = capped(items);
  return shown.join(sep) + (more ? `${sep}+${more} more` : "");
}

/** "2 commands failed · 1 stopped": failures named by what ran, stops counted apart. */
function problemPhrase(r: Receipt): string {
  const parts: string[] = [];
  if (r.failed.length) parts.push(`${r.failed.every((p) => p.tool === "Bash") ? plural(r.failed.length, "command") : plural(r.failed.length, "tool call")} failed`);
  if (r.stopped.length) parts.push(`${r.stopped.length} stopped`);
  return parts.length ? parts.join(" · ") : "no failures";
}

function changedPhrase(r: Receipt): string {
  const named = r.changed.length ? `changed ${plural(r.changed.length, "file")}` : "";
  const unnamed = r.unnamed_edits ? `${plural(r.unnamed_edits, named ? "more edit" : "file edit", named ? "more edits" : "file edits")} without a path` : "";
  return [named, unnamed].filter(Boolean).join(" · ") || "no file edits";
}

/** "script · exit 127", or the category alone when the exit code isn't that command's. */
const commandLabel = (p: Problem): string => (p.category ? (p.exit_code === undefined ? p.category : `${p.category} · exit ${p.exit_code}`) : "");

/** What a problem row says: the tool and target, what kind of command and how it exited, plus the outcome unless the heading already says it. */
const problemText = (p: Problem) => {
  const what = [p.tool, p.target].filter(Boolean).join(" ") + (p.category ? `  ${commandLabel(p)}` : "");
  return p.outcome === "failed" ? what : `${what} ${p.outcome}`;
};

/** "force push ×2", "edit CI config  .github/workflows/ci.yml", "force push (failed)". */
const reviewText = (v: Review, file = (s: string) => s): string =>
  [riskText(v.flag) + (v.times > 1 ? ` ×${v.times}` : ""), v.target ? file(v.target) : "", v.outcome === "failed" ? "(failed)" : v.outcome === "unknown" ? "(outcome unknown)" : ""].filter(Boolean).join(" ");

export interface Style {
  bold: (s: string) => string;
  dim: (s: string) => string;
  red: (s: string) => string;
  green: (s: string) => string;
}
export const PLAIN: Style = { bold: (s) => s, dim: (s) => s, red: (s) => s, green: (s) => s };
export const ANSI: Style = {
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  red: (s) => `\x1b[31m${s}\x1b[39m`,
  green: (s) => `\x1b[32m${s}\x1b[39m`,
};

/** The short message for a session with nothing to report yet; null when it's done. */
function notDone(r: Receipt, inv: string, st: Style, now: number, again: string): string[] | null {
  if (r.state === "start_only") {
    return [st.bold(day(r.started_at)), r.prompted ? "Ended after the first prompt." : "Ended right after it started.", st.dim(`If it ran longer than that:  ${inv} doctor`)];
  }
  if (r.state === "recording") {
    const age = r.last_at ? Math.max(0, Math.round((now - Date.parse(r.last_at)) / 1000)) : 0;
    return [st.bold(`Recording · started ${clock(r.started_at, false)} · last event ${age} s ago`), st.dim(again)];
  }
  return null;
}

/**
 * Names come from whatever the session touched. Control and text-direction characters would let a
 * file name rewrite the lines around it.
 */
const printable = <T>(v: T): T =>
  typeof v === "string" ? (v.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, "\ufffd") as T)
  : Array.isArray(v) ? (v.map(printable) as T)
  : v && typeof v === "object" ? (Object.fromEntries(Object.entries(v).map(([k, x]) => [k, printable(x)])) as T)
  : v;

/** A markdown code span, fenced with more backticks than the text contains in a row. */
function code(s: string): string {
  const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((x) => x.length));
  return longest === 0 ? `\`${s}\`` : `${"`".repeat(longest + 1)} ${s} ${"`".repeat(longest + 1)}`;
}

/** The terminal receipt. `inv` is how the user runs the recorder (for the commands it suggests). */
export function renderReceipt(receipt: Receipt, inv: string, st: Style = PLAIN, now = Date.now()): string[] {
  const r = printable(receipt);
  const label = (s: string) => "  " + st.dim(s.padEnd(10));
  const cont = "  " + "".padEnd(10);
  const recording = r.state === "recording";
  if (r.state === "start_only") return ["", ...notDone(r, inv, st, now, "")!];

  const out: string[] = [""];
  const failures = r.failed.length || r.stopped.length;
  const head = [...(r.review.length ? [st.red(`${r.review.length} to review`)] : []), failures ? st.red(problemPhrase(r)) : problemPhrase(r), changedPhrase(r)];
  if (r.checks && !recording) head.push(r.checks.state === "passed" ? st.green(checksText(r.checks)) : st.red(checksText(r.checks)));
  if (recording) {
    out.push(notDone(r, inv, st, now, "")![0]);
    if (r.model.calls) head.push(money(r.cost_usd));
    out.push("So far: " + head.join(" · "));
  } else {
    out.push(st.bold([day(r.started_at), elapsed(r.elapsed_ms), r.model.calls ? money(r.cost_usd) : ""].filter(Boolean).join(" · ")));
    out.push(head.join(" · "));
  }
  out.push("");

  const review = capped(r.review);
  review.shown.forEach((v, i) => out.push(`${i === 0 ? label("Review") : cont}${clock(v.at)}  ${st.red(reviewText(v))}`));
  if (review.more) out.push(`${cont}+${review.more} more`);
  for (const [heading, list] of [["Failed", r.failed], ["Stopped", r.stopped]] as const) {
    const { shown, more } = capped(list);
    shown.forEach((p, i) => {
      out.push(`${i === 0 ? label(heading) : cont}${clock(p.at)}  ${st.red(problemText(p))}${p.duration_ms != null ? "  " + st.dim(ms(p.duration_ms)) : ""}`);
    });
    if (more) out.push(`${cont}+${more} more`);
  }
  const edits = [...r.changed.map((c) => `${c.file} (${c.verb})`)];
  if (edits.length || r.unnamed_edits) {
    const { shown, more } = capped(edits);
    const rest = [...(more ? [`+${more} more`] : []), ...(r.unnamed_edits ? [`${plural(r.unnamed_edits, "edit")} without a path`] : [])];
    out.push(`${label("Changed")}${[...shown, ...rest].join(" · ")}`);
  }
  if (recording) {
    out.push("");
    out.push(st.dim(`Run again when the session goes quiet, or see it so far:  ${inv} open`));
    return out;
  }
  const looked = [...(r.read.length ? [capList(r.read)] : []), ...r.searched.slice(0, 3).map((s) => `searched ${s}`)];
  if (looked.length) out.push(`${label("Read")}${looked.join(" · ")}`);
  if (r.model.calls) {
    const share = r.model.total_input_tokens ? Math.round((100 * r.model.cache_read_tokens) / r.model.total_input_tokens) : 0;
    out.push(`${label("Model")}${[plural(r.model.calls, "call"), r.model.models.map(modelName).join(", "), `${tokens(r.model.total_input_tokens)} in${share ? ` (${share}% cached)` : ""}`, `${tokens(r.model.output_tokens)} out`].filter(Boolean).join(" · ")}`);
  } else {
    out.push(`${label("Model")}no telemetry for this session · ${inv} doctor`);
  }
  r.subagents.slice(0, 3).forEach((s, i) => {
    const parts = [s.type, s.duration_ms != null ? ms(s.duration_ms) : "", s.tool_calls != null ? plural(s.tool_calls, "tool call") : ""].filter(Boolean);
    out.push(`${i === 0 ? label(r.subagents.length > 1 ? "Subagents" : "Subagent") : cont}${parts.join(" · ")}`);
  });
  if (r.subagents.length > 3) out.push(`${cont}+${r.subagents.length - 3} more`);
  out.push("");
  out.push(`${label("Timeline")}${inv} open        ${st.dim("PR note")}  ${inv} last --md`);
  return out;
}

/**
 * A short markdown note for a PR description or chat. A session that only started,
 * or is still going, gets the same short message as the terminal instead.
 */
export function renderMarkdown(receipt: Receipt, inv: string, now = Date.now()): string[] {
  const r = printable(receipt);
  const early = notDone(r, inv, PLAIN, now, `Run \`${inv} last --md\` again when the session goes quiet.`);
  if (early) return early;
  const head = ["**Agent session**", "Claude Code", ...r.model.models.map(modelName), elapsed(r.elapsed_ms), r.model.calls ? money(r.cost_usd) : ""].filter(Boolean).join(" · ");
  const row = (p: Problem) => `${[p.tool, p.target ? code(p.target) : "", commandLabel(p)].filter(Boolean).join(" ")}${p.outcome === "failed" ? "" : ` (${p.outcome})`} at ${clock(p.at)}`;
  const lines = [head];
  if (r.review.length) lines.push(`- **Review:** ${capList(r.review.map((v) => `${reviewText(v, code)} at ${clock(v.at)}`))}`);
  if (r.failed.length) lines.push(`- Failed: ${capList(r.failed.map(row))}`);
  if (r.stopped.length) lines.push(`- Stopped: ${capList(r.stopped.map(row))}`);
  const edits = r.changed.map((c) => `${code(c.file)} (${c.verb})`);
  const unnamed = r.unnamed_edits ? [`${plural(r.unnamed_edits, r.changed.length ? "more edit" : "edit", r.changed.length ? "more edits" : "edits")} without a path`] : [];
  lines.push(edits.length || unnamed.length ? `- Changed: ${[capList(edits), ...unnamed].filter(Boolean).join(", ")}` : "- No file edits");
  if (r.checks) {
    const t = checksText(r.checks);
    lines.push(`- ${t[0].toUpperCase()}${t.slice(1)}`);
  }
  lines.push(`- ${[plural(r.tool_calls, "tool call"), plural(r.model.calls, "model call"), r.subagents.length ? plural(r.subagents.length, "subagent") : ""].filter(Boolean).join(", ")}`);
  lines.push("", "<sub>Recorded by GMAN</sub>");
  return lines;
}
