// `gman open`: render one recorded session as a single self-contained HTML file
// (no server, no port, no external assets) and open it in the browser.
//
// It reads only the local sink's files: finalized, privacy-stripped
// gman.activity.v1 records. The raw journal (which holds unstripped hook and
// OTLP payloads) is never read here.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { GmanLayout } from "../runtime/paths.ts";
import { riskFlagsOf, riskText } from "../../../gman-activity-core/src/risk.ts";
import { safeWriteFileAtomic, ensureSafeDir } from "../settings/atomic-write.ts";

export const sessionsDir = (L: GmanLayout) => path.join(L.root, "sessions");
export const viewDir = (L: GmanLayout) => path.join(L.root, "view");

export interface SessionFile {
  id: string;
  file: string;
  mtimeMs: number;
}

export function listSessions(L: GmanLayout): SessionFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(sessionsDir(L));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".jsonl"))
    .map((n) => {
      const file = path.join(sessionsDir(L), n);
      return { id: n.slice(0, -".jsonl".length), file, mtimeMs: fs.statSync(file).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function loadActivities(file: string): any[] {
  const out: any[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const rec = JSON.parse(line);
      if (rec?.activity) out.push(rec.activity);
    } catch {
      /* torn trailing line */
    }
  }
  return out;
}

/** When an activity happened, or failing that when it arrived. */
export const timeOf = (a: any): string | null => a?.occurred_at ?? a?.observed_at ?? null;
const msOf = (a: any): number => {
  const t = timeOf(a);
  const ms = t == null ? NaN : Date.parse(t);
  return Number.isFinite(ms) ? ms : NaN;
};
/** Order activities by time as instants (not as strings); undated ones go last. */
export function byTime(a: any, b: any): number {
  const ta = msOf(a);
  const tb = msOf(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return Number.isNaN(ta) ? (Number.isNaN(tb) ? 0 : 1) : -1;
  return ta - tb;
}

export interface SessionSummary {
  session_id: string;
  provider_session_id: string | null;
  activities: number;
  by_type: Record<string, number>;
  llm_requests: number;
  tool_calls: number;
  tool_failures: number;
  joined_tool_calls: number;
  hook_only_tool_calls: number;
  subagents: number;
  capture_gaps: number;
  /** Uncached input tokens only, as Claude Code reports them. */
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  /** Everything the model read: uncached + cache read + cache creation. */
  total_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  first_at: string | null;
  last_at: string | null;
}

export function summarize(sessionId: string, acts: any[]): SessionSummary {
  const s: SessionSummary = {
    session_id: sessionId,
    provider_session_id: acts.find((a) => a?.source?.source_session_id)?.source?.source_session_id ?? null,
    activities: acts.length,
    by_type: {},
    llm_requests: 0,
    tool_calls: 0,
    tool_failures: 0,
    joined_tool_calls: 0,
    hook_only_tool_calls: 0,
    subagents: 0,
    capture_gaps: 0,
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    total_input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    first_at: null,
    last_at: null,
  };
  const dated: any[] = [];
  for (const a of acts) {
    const t = a?.activity_type ?? "unknown";
    s.by_type[t] = (s.by_type[t] ?? 0) + 1;
    if (t === "llm.request") {
      s.llm_requests++;
      s.input_tokens += a.llm?.input_tokens ?? 0;
      s.cache_read_tokens += a.llm?.cache_read_tokens ?? 0;
      s.cache_creation_tokens += a.llm?.cache_creation_tokens ?? 0;
      s.output_tokens += a.llm?.output_tokens ?? 0;
      s.cost_usd += a.llm?.cost_usd ?? 0;
    }
    if (t === "tool.call") {
      s.tool_calls++;
      if (a.execution_status === "failure") s.tool_failures++;
      if (a.provenance?.hook && a.provenance?.otel) s.joined_tool_calls++;
      if (a.provenance?.orphan_reason === "hook_only") s.hook_only_tool_calls++;
    }
    if (t === "subagent.lifecycle" && a.subagent?.phase === "start") s.subagents++;
    if (t === "capture.gap") s.capture_gaps++;
    if (!Number.isNaN(msOf(a))) dated.push(a);
  }
  dated.sort(byTime);
  s.first_at = dated.length ? timeOf(dated[0]) : null;
  s.last_at = dated.length ? timeOf(dated[dated.length - 1]) : null;
  s.total_input_tokens = s.input_tokens + s.cache_read_tokens + s.cache_creation_tokens;
  s.cost_usd = Math.round(s.cost_usd * 1e6) / 1e6;
  return s;
}

const esc = (v: unknown): string =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function describe(a: any): string {
  switch (a?.activity_type) {
    case "tool.call":
      return [a.tool?.name, a.tool?.target ? `→ ${a.tool.target}` : "", a.tool?.mcp_server ? `(MCP ${a.tool.mcp_server})` : ""].filter(Boolean).join(" ");
    case "llm.request":
      return `${a.llm?.model ?? "model"} · ${llmInput(a.llm)} in / ${a.llm?.output_tokens ?? "?"} out`;
    case "subagent.lifecycle":
      return `${a.subagent?.agent_type ?? "subagent"} ${a.subagent?.phase ?? ""}`;
    case "subagent.summary":
      return `${a.subagent?.agent_type ?? "subagent"}: ${a.subagent?.total_tool_uses ?? "?"} tool uses`;
    case "session.start":
      return `session ${a.session?.session_source ?? ""}`;
    case "prompt.submit":
      return "prompt submitted (text not recorded)";
    case "capture.gap":
      return a.source?.source_event_type ? `unrecognized event: ${a.source.source_event_type}` : "capture gap";
    default:
      return "";
  }
}

/** Input as the model read it: uncached + cache read + cache creation, with the cached share. */
function llmInput(llm: any): string {
  if (typeof llm?.input_tokens !== "number") return "?";
  const read = llm.cache_read_tokens ?? 0;
  const total = llm.input_tokens + read + (llm.cache_creation_tokens ?? 0);
  return read > 0 ? `${total} (${read} cached)` : String(total);
}

function evidence(a: any): string {
  const p = a?.provenance ?? {};
  const parts = [p.hook ? "hook" : "", p.otel ? "telemetry" : ""].filter(Boolean);
  if (p.orphan_reason) parts.push(`(${p.orphan_reason.replace(/_/g, " ")})`);
  return parts.join(" + ");
}

export function renderHtml(sum: SessionSummary, acts: any[]): string {
  const sorted = [...acts].sort(byTime);
  const rows = sorted
    .map((a) => {
      const status = a.execution_status ?? "";
      const dur = a.tool?.duration_ms ?? a.llm?.duration_ms ?? a.subagent?.duration_ms;
      return `<tr class="s-${esc(status)}"><td class="mono">${esc(timeOf(a)?.replace("T", " ").replace("Z", "") ?? "time unknown")}</td><td>${esc(a.activity_type)}</td><td>${esc(describe(a))}${riskFlagsOf(a.tool?.flags).map((f) => ` <span class="flag">${esc(riskText(f))}</span>`).join("")}</td><td>${esc(status === "not_applicable" ? "" : status)}</td><td class="num">${dur != null ? esc(Math.round(dur)) + " ms" : ""}</td><td class="ev">${esc(evidence(a))}</td></tr>`;
    })
    .join("\n");
  const stat = (label: string, v: unknown) => `<div class="stat"><div class="v">${esc(v)}</div><div class="l">${esc(label)}</div></div>`;
  const gapsNote =
    sum.hook_only_tool_calls > 0 && sum.llm_requests === 0
      ? `<p class="note">No telemetry arrived for this session, so model calls, tokens and exact event times are missing. Tool calls come from hooks only. Run <code>gman doctor</code> to see why.</p>`
      : sum.hook_only_tool_calls > 0
        ? `<p class="note">${esc(sum.hook_only_tool_calls)} tool call(s) have hook evidence only (no matching telemetry record).</p>`
        : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>GMAN session ${esc(sum.session_id.slice(0, 8))}</title>
<style>
:root{color-scheme:light dark;--fg:#1d1d1f;--mut:#6e6e73;--bd:#e3e3e6;--bg:#fff;--fail:#b3261e;--card:#f6f6f7}
@media (prefers-color-scheme:dark){:root{--fg:#ececef;--mut:#a1a1a8;--bd:#2e2e33;--bg:#141416;--fail:#ff8a80;--card:#1c1c20}}
body{margin:0;padding:32px;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg)}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--mut);margin:0 0 24px}
.stats{display:flex;flex-wrap:wrap;gap:12px;margin-bottom:20px}.stat{background:var(--card);border-radius:8px;padding:10px 14px;min-width:110px}
.stat .v{font-size:18px;font-weight:600}.stat .l{color:var(--mut);font-size:12px}
.note{background:var(--card);border-left:3px solid var(--mut);padding:8px 12px;border-radius:4px}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--bd);vertical-align:top}
th{color:var(--mut);font-weight:500;font-size:12px}.mono{font-family:ui-monospace,Menlo,monospace;font-size:12px;white-space:nowrap}
.num{text-align:right;white-space:nowrap}.ev{color:var(--mut);font-size:12px}tr.s-failure td,tr.s-denied td{color:var(--fail)}
.flag{border:1px solid var(--fail);color:var(--fail);border-radius:4px;padding:0 5px;font-size:12px;white-space:nowrap}
footer{margin-top:24px;color:var(--mut);font-size:12px}
</style></head><body>
<h1>Claude Code session</h1>
<p class="sub mono">GMAN ${esc(sum.session_id)}${sum.provider_session_id ? " · Claude " + esc(sum.provider_session_id) : ""}<br>${esc(sum.first_at ?? "?")} → ${esc(sum.last_at ?? "?")}</p>
<div class="stats">${stat("activities", sum.activities)}${stat("tool calls", sum.tool_calls)}${stat("failed", sum.tool_failures)}${stat("model calls", sum.llm_requests)}${stat("tokens in/out", `${sum.total_input_tokens}/${sum.output_tokens}`)}${stat("cached input", sum.total_input_tokens ? `${Math.round((100 * sum.cache_read_tokens) / sum.total_input_tokens)}%` : "–")}${stat("cost (USD)", sum.cost_usd.toFixed(4))}${stat("subagents", sum.subagents)}${stat("capture gaps", sum.capture_gaps)}</div>
${gapsNote}
<table><thead><tr><th>time (UTC)</th><th>activity</th><th>detail</th><th>status</th><th class="num">duration</th><th>evidence</th></tr></thead>
<tbody>
${rows}
</tbody></table>
<footer>Recorded locally by GMAN. Metadata only: prompt text, file contents and command output are not part of these records.</footer>
</body></html>
`;
}

/** Write the HTML for a session under GMAN_HOME/view and return its path. */
export function writeView(L: GmanLayout, sum: SessionSummary, acts: any[]): string {
  ensureSafeDir(viewDir(L), L.root, 0o700);
  const out = path.join(viewDir(L), `${sum.session_id}.html`);
  safeWriteFileAtomic(out, renderHtml(sum, acts), { mode: 0o600, trustedRoot: L.root });
  return out;
}

/** Best-effort: open a file in the default browser. Returns false when there's no opener. */
export function openInBrowser(file: string, env: NodeJS.ProcessEnv): boolean {
  const cmd = process.platform === "darwin" ? "open" : env.WSL_DISTRO_NAME ? "wslview" : "xdg-open";
  if (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.WSL_DISTRO_NAME) return false;
  try {
    const child = spawn(cmd, [file], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
