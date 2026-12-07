// `gman last`: the receipt for one session, built from the local sink's
// stripped gman.activity.v1 records (the same files `gman open` reads).
import { summarize, type SessionSummary } from "./viewer.ts";

const WRITE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob"]);
const PROBLEM = new Set(["failure", "timeout", "denied", "cancelled"]);
/** Newest activity younger than this: the session is treated as still going. */
export const RECORDING_WINDOW_MS = 30_000;
const LIST_CAP = 6;

export interface Problem {
  at: string | null;
  tool: string;
  target?: string;
  /** failed, interrupted, timed out, denied, cancelled */
  outcome: string;
  duration_ms?: number;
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
  problems: Problem[];
  changed: { file: string; verb: "edited" | "written" }[];
  read: string[];
  searched: string[];
  model: { calls: number; models: string[]; total_input_tokens: number; cache_read_tokens: number; output_tokens: number };
  subagents: { type: string; duration_ms?: number; tool_calls?: number }[];
  prompted: boolean;
  summary: SessionSummary;
}

const timeOf = (a: any): string | null => a?.occurred_at ?? a?.observed_at ?? null;

function outcomeOf(a: any): string {
  if (a.execution_status === "failure") return a.tool?.error_kind === "interrupt" ? "interrupted" : "failed";
  if (a.execution_status === "timeout") return "timed out";
  return a.execution_status; // denied, cancelled
}

export function buildReceipt(sessionId: string, acts: any[], now = Date.now()): Receipt {
  const summary = summarize(sessionId, acts);
  const sorted = [...acts].sort((a, b) => {
    const ta = timeOf(a) ?? "";
    const tb = timeOf(b) ?? "";
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });
  const problems: Problem[] = [];
  const changed: Receipt["changed"] = [];
  const read: string[] = [];
  const searched: string[] = [];
  const models: string[] = [];
  const subagents: Receipt["subagents"] = [];
  let lifecycleStarts: string[] = [];
  for (const a of sorted) {
    const t = a?.activity_type;
    if (t === "tool.call" && a.tool?.name) {
      const name: string = a.tool.name;
      const target: string | undefined = a.tool.target || undefined;
      if (PROBLEM.has(a.execution_status)) {
        problems.push({ at: timeOf(a), tool: name, ...(target ? { target } : {}), outcome: outcomeOf(a), ...(a.tool.duration_ms != null ? { duration_ms: a.tool.duration_ms } : {}) });
      } else if (target && WRITE_TOOLS.has(name)) {
        if (!changed.some((c) => c.file === target)) changed.push({ file: target, verb: name === "Write" ? "written" : "edited" });
      } else if (target && name === "Read") {
        if (!read.includes(target)) read.push(target);
      } else if (target && SEARCH_TOOLS.has(name)) {
        if (!searched.includes(target)) searched.push(target);
      }
    }
    if (t === "llm.request" && a.llm?.model && !models.includes(a.llm.model)) models.push(a.llm.model);
    if (t === "subagent.summary") subagents.push({ type: a.subagent?.agent_type ?? "subagent", ...(a.subagent?.duration_ms != null ? { duration_ms: a.subagent.duration_ms } : {}), ...(a.subagent?.total_tool_uses != null ? { tool_calls: a.subagent.total_tool_uses } : {}) });
    if (t === "subagent.lifecycle" && a.subagent?.phase === "start") lifecycleStarts.push(a.subagent?.agent_type ?? "subagent");
  }
  // Subagents that ended without a summary still count, by their start.
  for (const s of subagents) {
    const i = lifecycleStarts.indexOf(s.type);
    if (i >= 0) lifecycleStarts.splice(i, 1);
  }
  for (const type of lifecycleStarts) subagents.push({ type });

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
    problems,
    changed,
    read,
    searched,
    model: { calls: summary.llm_requests, models, total_input_tokens: summary.total_input_tokens, cache_read_tokens: summary.cache_read_tokens, output_tokens: summary.output_tokens },
    subagents,
    prompted: (summary.by_type["prompt.submit"] ?? 0) > 0,
    summary,
  };
}

// ---------- formatting ----------

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n: number) => String(n).padStart(2, "0");
export const clock = (iso: string | null, sec = true): string => {
  if (!iso) return "--:--";
  const d = new Date(iso);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}${sec ? ":" + p2(d.getSeconds()) : ""}`;
};
export const day = (iso: string | null): string => {
  if (!iso) return "";
  const d = new Date(iso);
  return `${MON[d.getMonth()]} ${d.getDate()} ${clock(iso, false)}`;
};
export const elapsed = (ms: number | null): string => {
  if (ms == null || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} m`;
  return `${Math.floor(m / 60)} h ${m % 60} m`;
};
export const money = (usd: number): string => "$" + (usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2));
export const tokens = (n: number): string => (n < 1000 ? String(n) : n < 100_000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : Math.round(n / 1000) + "k");
const ms = (n?: number) => (n == null ? "" : n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`);
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** claude-haiku-5-5 → Haiku 5.5; anything else unchanged. */
export function modelName(m: string): string {
  const x = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(m);
  if (!x) return m;
  return x[1][0].toUpperCase() + x[1].slice(1) + " " + x[2] + (x[3] ? "." + x[3] : "");
}

function capList(items: string[], sep = ", "): string {
  return items.length > LIST_CAP ? items.slice(0, LIST_CAP).join(sep) + `${sep}+${items.length - LIST_CAP} more` : items.join(sep);
}

/** "2 commands failed · 1 denied" — counts by outcome, Bash calls named as commands. */
function problemPhrase(r: Receipt): string {
  if (!r.problems.length) return "no failures";
  const groups = new Map<string, Problem[]>();
  for (const p of r.problems) {
    const k = p.outcome === "interrupted" ? "failed" : p.outcome;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  return [...groups.entries()]
    .map(([outcome, ps]) => (ps.every((p) => p.tool === "Bash") ? `${plural(ps.length, "command")} ${outcome}` : `${plural(ps.length, "tool call")} ${outcome}`))
    .join(" · ");
}

function changedPhrase(r: Receipt): string {
  return r.changed.length ? `changed ${plural(r.changed.length, "file")}` : "no files changed";
}

export interface Style {
  bold: (s: string) => string;
  dim: (s: string) => string;
  red: (s: string) => string;
}
export const PLAIN: Style = { bold: (s) => s, dim: (s) => s, red: (s) => s };
export const ANSI: Style = {
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  red: (s) => `\x1b[31m${s}\x1b[39m`,
};

/** The terminal receipt. `inv` is how the user runs the recorder (for the commands it suggests). */
export function renderReceipt(r: Receipt, inv: string, st: Style = PLAIN, now = Date.now()): string[] {
  const label = (s: string) => "  " + st.dim(s.padEnd(10));
  const cont = "  " + "".padEnd(10);
  const out: string[] = [""];

  if (r.state === "start_only") {
    out.push(st.bold(day(r.started_at)));
    out.push(r.prompted ? "Ended after the first prompt." : "Ended right after it started.");
    out.push(st.dim(`If it ran longer than that:  ${inv} doctor`));
    return out;
  }

  const recording = r.state === "recording";
  if (recording) {
    const age = r.last_at ? Math.max(0, Math.round((now - Date.parse(r.last_at)) / 1000)) : 0;
    out.push(st.bold(`Recording · started ${clock(r.started_at, false)} · last event ${age} s ago`));
  } else {
    out.push(st.bold([day(r.started_at), elapsed(r.elapsed_ms), r.model.calls ? money(r.cost_usd) : ""].filter(Boolean).join(" · ")));
  }
  const prob = r.problems.length ? st.red(problemPhrase(r)) : problemPhrase(r);
  const head = [prob, changedPhrase(r), ...(recording && r.model.calls ? [money(r.cost_usd)] : [])];
  out.push((recording ? "So far: " : "") + head.join(" · "));
  out.push("");

  r.problems.forEach((p, i) => {
    const what = [p.tool, p.target].filter(Boolean).join(" ");
    // Under "Failed", only an outcome other than a plain failure needs saying.
    out.push(`${i === 0 ? label("Failed") : cont}${clock(p.at)}  ${st.red(p.outcome === "failed" ? what : `${what} ${p.outcome}`)}${p.duration_ms != null ? "  " + st.dim(ms(p.duration_ms)) : ""}`);
  });
  if (r.changed.length) out.push(`${label("Changed")}${capList(r.changed.map((c) => `${c.file} (${c.verb})`), " · ")}`);
  if (!recording) {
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
  } else {
    out.push("");
    out.push(st.dim(`Run again when the session goes quiet, or see it so far:  ${inv} open`));
  }
  return out;
}

/** A short markdown note for a PR description or chat. */
export function renderMarkdown(r: Receipt): string[] {
  const head = ["**Agent session**", "Claude Code", ...r.model.models.map(modelName), elapsed(r.elapsed_ms), r.model.calls ? money(r.cost_usd) : ""].filter(Boolean).join(" · ");
  const lines = [head];
  if (r.problems.length) lines.push(`- Failed: ${r.problems.map((p) => `${[p.tool, p.target ? `\`${p.target}\`` : ""].filter(Boolean).join(" ")}${p.outcome === "failed" ? "" : ` (${p.outcome})`} at ${clock(p.at)}`).join(", ")}`);
  lines.push(r.changed.length ? `- Changed: ${r.changed.map((c) => `\`${c.file}\` (${c.verb})`).join(", ")}` : "- Changed: no files");
  lines.push(`- ${[plural(r.tool_calls, "tool call"), plural(r.model.calls, "model call"), r.subagents.length ? plural(r.subagents.length, "subagent") : ""].filter(Boolean).join(", ")}`);
  lines.push("", "<sub>Recorded by GMAN</sub>");
  return lines;
}
