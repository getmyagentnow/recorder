// `gman last`: the session receipt, built from synthetic stripped activities, and
// the plain `doctor` rendering. No real session data.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReceipt, renderReceipt, renderMarkdown, modelName, clock, ANSI, PLAIN } from "./receipt.ts";
import { renderChecks, scopeCheck, type Check } from "./doctor.ts";
import { ensureLayout } from "../runtime/paths.ts";
import { defaultRegistry } from "../adapter/registry.ts";
import { dispatch, EXIT, type CliContext } from "../cli/dispatch.ts";
import { parseCommand, isParseError } from "../cli/parse.ts";
import { setDeliveryTarget } from "../delivery/state.ts";

let n = 0;
const ok = (cond: unknown, msg: string) => {
  assert.ok(cond, msg);
  n++;
};

const T0 = Date.UTC(2026, 0, 5, 15, 30, 0);
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
let seq = 0;
const act = (type: string, s: number | null, extra: Record<string, unknown> = {}) => ({
  schema_version: "gman.activity.v1",
  event_id: `e${seq++}`,
  activity_type: type,
  source: { provider: "claude-code", source_session_id: "cc-session-1" },
  occurred_at: s == null ? null : at(s),
  observed_at: s == null ? null : at(s),
  sequence: null,
  execution_status: "not_applicable",
  normalization_status: "parsed",
  correlation: {},
  provenance: { otel: true, hook: true, normalizer_version: "test" },
  content_scope: "metadata_only",
  privacy: { stripped_fields: [], preview_state: "absent", paths: "relative" },
  ...extra,
});
const tool = (s: number, name: string, status: string, more: Record<string, unknown> = {}) => act("tool.call", s, { execution_status: status, tool: { name, is_mcp: false, duration_ms: 12, ...more } });
const llm = (s: number, cost: number) => act("llm.request", s, { execution_status: "success", llm: { model: "claude-haiku-5-5", input_tokens: 2, cache_read_tokens: 20000, cache_creation_tokens: 150, output_tokens: 120, cost_usd: cost, duration_ms: 900 } });

const SESSION = [
  act("session.start", 0, { session: { session_source: "startup", cwd_present: false, duplicates_collapsed: 0 } }),
  act("prompt.submit", 1),
  llm(2, 0.0003),
  tool(2, "Read", "success", { target: "note.txt" }),
  tool(3, "Read", "success", { target: "calc.py" }),
  tool(4, "Edit", "success", { target: "calc.py" }),
  llm(5, 0.0004),
  tool(5, "Bash", "failure", { error_kind: "tool_error", duration_ms: 20 }),
  tool(6, "Bash", "failure", { error_kind: "interrupt", duration_ms: 8 }),
  tool(7, "Grep", "success", { target: "." }),
  tool(8, "Write", "denied", { target: "secrets.env" }),
  act("subagent.lifecycle", 9, { subagent: { agent_type: "general-purpose", agent_id: "a1", phase: "start" } }),
  llm(10, 0.0015),
  act("subagent.summary", 11, { subagent: { agent_type: "general-purpose", total_tokens: 12000, total_tool_uses: 1, duration_ms: 2900 } }),
  act("subagent.lifecycle", 11, { subagent: { agent_type: "general-purpose", agent_id: "a1", phase: "stop" } }),
  tool(12, "Write", "success", { target: "summary.md" }),
  tool(12, "Edit", "success", { target: "summary.md" }),
  llm(14, 0.0006),
];
const LATER = T0 + 3600_000;

// ---------- the receipt ----------
const r = buildReceipt("s-1", SESSION, LATER);
ok(r.state === "done", "an hour later the session is done");
ok(r.elapsed_ms === 14_000, "elapsed is first to last activity");
ok(Math.abs(r.cost_usd - 0.0028) < 1e-9, "cost is the sum of model calls");
ok(r.problems.length === 3, "two failed commands and one denied write are problems");
ok(r.problems[1].outcome === "interrupted" && r.problems[2].outcome === "denied", "each problem keeps its own outcome");
ok(JSON.stringify(r.changed) === JSON.stringify([{ file: "calc.py", verb: "edited" }, { file: "summary.md", verb: "written" }]), "changed files: Edit/Write targets, first verb wins, denied writes excluded");
ok(r.read.join() === "note.txt,calc.py" && r.searched.join() === ".", "reads and searches are listed");
ok(r.model.calls === 4 && r.model.models.join() === "claude-haiku-5-5", "model calls and models");
ok(r.subagents.length === 1 && r.subagents[0].tool_calls === 1 && r.subagents[0].duration_ms === 2900, "a summarized subagent counts once");

const text = renderReceipt(r, "gman", PLAIN, LATER).join("\n");
ok(text.includes("14 s · $0.0028"), "header: elapsed and cost");
ok(text.includes("2 commands failed · 1 tool call denied · changed 2 files"), "headline counts by outcome, Bash calls named as commands");
ok(text.includes(`  Failed    ${clock(at(5))}  Bash  20 ms`), "a failure row: time, tool, duration");
ok(text.includes(`${clock(at(6))}  Bash interrupted`), "an interrupted call says so");
ok(text.includes(`${clock(at(8))}  Write secrets.env denied`), "a denied call names its target");
ok(text.includes("Changed   calc.py (edited) · summary.md (written)"), "changed row");
ok(text.includes("Read      note.txt, calc.py · searched ."), "read row");
ok(/Model     4 calls · Haiku 5\.5 · 80\.6k in \(99% cached\) · 480 out/.test(text), "model row: calls, model, input with cached share, output");
ok(text.includes("Subagent  general-purpose · 2.9 s · 1 tool call"), "subagent row");
ok(text.includes("gman open") && text.includes("gman last --md"), "points at the timeline and the PR note");
ok(!/recogni[sz]ed|metadata|verified|as reported|not recorded|\x1b\[/i.test(text), "plain voice, no hedges, no color codes without a terminal");
ok(renderReceipt(r, "gman", ANSI, LATER).join("\n").includes("\x1b[31m2 commands failed"), "on a terminal, failures are red");

// A clean session.
const clean = buildReceipt("s-2", [act("prompt.submit", 0), llm(1, 0.01), tool(2, "Read", "success", { target: "a.ts" })], LATER);
const cleanText = renderReceipt(clean, "gman", PLAIN, LATER).join("\n");
ok(cleanText.includes("no failures · no files changed") && !cleanText.includes("Failed"), "nothing failed, nothing changed: said plainly");
ok(cleanText.includes("$0.01"), "costs of a cent and more show two decimals");

// Hooks only, no telemetry.
const hooksOnly = renderReceipt(buildReceipt("s-3", [tool(0, "Bash", "success"), tool(3, "Read", "success", { target: "x" })], LATER), "npx @gman-ai/recorder", PLAIN, LATER).join("\n");
ok(hooksOnly.includes("Model     no telemetry for this session · npx @gman-ai/recorder doctor"), "no model calls: points at doctor");
ok(!/\$\d/.test(hooksOnly.split("\n")[1]), "no cost in the header without telemetry");

// Still recording.
const rec = buildReceipt("s-1", SESSION.slice(0, 9), T0 + 11_000);
ok(rec.state === "recording", "newest activity under 30 s old: recording");
const recText = renderReceipt(rec, "gman", PLAIN, T0 + 11_000).join("\n");
ok(recText.includes(`Recording · started ${clock(at(0), false)} · last event 5 s ago`), "recording header");
ok(recText.includes("So far: 2 commands failed · changed 1 file · $0.0007"), "recording headline");
ok(!recText.includes("Model ") && recText.includes("gman open"), "recording: short form, points at open");

// Only the start.
const start = buildReceipt("s-4", [act("session.start", 0), act("prompt.submit", 1)], LATER);
ok(start.state === "start_only", "no tool or model calls: start only");
const startText = renderReceipt(start, "gman", PLAIN, LATER).join("\n");
ok(startText.includes("Ended after the first prompt.") && startText.includes("gman doctor"), "start only: says what happened, points at doctor");
ok(renderReceipt(buildReceipt("s-5", [act("session.start", 0)], LATER), "gman", PLAIN, LATER).join("\n").includes("Ended right after it started."), "no prompt at all");

// The PR note.
const md = renderMarkdown(r).join("\n");
ok(md.startsWith("**Agent session** · Claude Code · Haiku 5.5 · 14 s · $0.0028"), "PR note header");
ok(md.includes(`- Failed: Bash at ${clock(at(5))}, Bash (interrupted) at ${clock(at(6))}, Write \`secrets.env\` (denied) at ${clock(at(8))}`), "PR note failures");
ok(md.includes("- Changed: `calc.py` (edited), `summary.md` (written)"), "PR note changes");
ok(md.includes("- 9 tool calls, 4 model calls, 1 subagent") && md.endsWith("<sub>Recorded by GMAN</sub>"), "PR note counts and signature");
ok(!/metadata|recogni[sz]ed/i.test(md), "PR note carries no disclaimers");

ok(modelName("claude-haiku-5-5") === "Haiku 5.5" && modelName("claude-opus-4-1-20250805") === "Opus 4.1" && modelName("claude-sonnet-4-20250514") === "Sonnet 4" && modelName("gpt-x") === "gpt-x", "model names");

// ---------- parsing ----------
const p = (a: string[]) => parseCommand(a);
ok(!isParseError(p(["last"])) && (p(["last", "--md"]) as any).md === true && (p(["last", "--json"]) as any).json === true, "last, last --md, last --json");
ok(isParseError(p(["last", "--md", "--json"])) && isParseError(p(["last", "abc"])) && isParseError(p(["last", "--md", "--md"])), "last rejects extra arguments");
ok((p(["doctor", "--verbose"]) as any).verbose === true && isParseError(p(["doctor", "--verbose", "--verbose"])) && isParseError(p(["doctor", "--quiet"])), "doctor --verbose");

// ---------- the command ----------
export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-last-"));
  try {
    fs.mkdirSync(path.join(tmp, "a"), { mode: 0o700 });
    const L = ensureLayout(path.join(tmp, "a", ".gman"));
    const io = () => {
      const out: string[] = [];
      const err: string[] = [];
      const ctx: CliContext = { L, env: {} as NodeJS.ProcessEnv, registry: defaultRegistry(), io: { out: (s) => out.push(s), err: (s) => err.push(s) } };
      return { ctx, out, err };
    };
    let c = io();
    ok((await dispatch(["last"], c.ctx)) === EXIT.ERROR && c.out.join("\n").includes("No sessions yet on this machine."), "no sessions: exit 1, one plain message");
    c = io();
    await dispatch(["last", "--json"], c.ctx);
    ok(JSON.parse(c.out[0]).session === null, "no sessions, --json: a null session");

    const dir = path.join(L.root, "sessions");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const write = (id: string, acts: any[], mtimeS: number) => {
      const f = path.join(dir, `${id}.jsonl`);
      fs.writeFileSync(f, acts.map((a) => JSON.stringify({ activity: a })).join("\n") + "\n", { mode: 0o600 });
      fs.utimesSync(f, mtimeS, mtimeS);
    };
    write("older-session", [act("session.start", 0)], 1_000_000);
    write("newer-session", SESSION, 2_000_000);
    c = io();
    ok((await dispatch(["last"], c.ctx)) === EXIT.OK && c.out.join("\n").includes("2 commands failed"), "last shows the newest session");
    c = io();
    await dispatch(["last", "--json"], c.ctx);
    const j = JSON.parse(c.out[0]);
    ok(j.session_id === "newer-session" && j.problems.length === 3 && j.summary.tool_calls === 9, "--json: the receipt as data");
    c = io();
    await dispatch(["last", "--md"], c.ctx);
    ok(c.out[0].startsWith("**Agent session**"), "--md: the PR note");

    // Cloud-only machine with nothing local: point at status for the cockpit link.
    fs.rmSync(dir, { recursive: true, force: true });
    setDeliveryTarget(L, { kind: "external", id: "https://api.example.test" });
    c = io();
    ok((await dispatch(["last"], c.ctx)) === EXIT.ERROR && c.out.join("\n").includes("go to https://api.example.test") && c.out.join("\n").includes("status"), "cloud target: says where sessions went");

    // ---------- doctor rendering ----------
    const checks: Check[] = [
      { status: "ok", label: "node", detail: "/usr/bin/node", quiet: true },
      { status: "fail", label: "recorder", detail: "not running", fix: "gman start" },
      { status: "ok", label: "telemetry in", detail: "arriving, last 3s ago" },
      { status: "warn", label: "gaps", detail: "down for a while", fix: "gman start" },
      { status: "info", label: "cloud", detail: "off", fix: "never shown" },
      { status: "ok", label: "delivery", name: "sessions", detail: "2 on this machine" },
      scopeCheck({ version: 1, scope: "project", otel: { state: "user-settings" }, node_path: "/n", projects: ["/p"], files: [] }),
    ];
    const lines: string[] = [];
    const failed = renderChecks(checks, { out: (s) => lines.push(s) });
    const doc = lines.join("\n");
    ok(failed === 1, "renderChecks returns how many failed");
    ok(!doc.includes("/usr/bin/node"), "a passing quiet check is hidden");
    ok(/^  FAIL  recorder +not running$/m.test(doc) && /fix: gman start/.test(doc), "a failure keeps its row and its fix");
    ok(/^  ok    Claude Code telemetry +arriving/m.test(doc), "telemetry arrival reads as Claude Code telemetry");
    ok(/^  warn  downtime /m.test(doc) && /^  ok    sessions +2 on this machine$/m.test(doc), "plain names: downtime, sessions");
    ok(/^        cloud +off$/m.test(doc) && !doc.includes("never shown"), "info rows have no mark and no fix");
    ok(/scope +this project only \(\/p\)/.test(doc), "scope row");
    const short: string[] = [];
    renderChecks([{ status: "fail", label: "hooks", detail: "missing in /home/dev/p/x.json", fix: "cd /home/dev/p && gman init" }], { out: (s) => short.push(s) }, { short: (s) => s.replace("/home/dev", "~") });
    ok(short[0].endsWith("missing in ~/p/x.json") && short[1].endsWith("fix: cd /home/dev/p && gman init"), "details may shorten paths; fix commands stay runnable");
    const verbose: string[] = [];
    renderChecks(checks, { out: (s) => verbose.push(s) }, { verbose: true });
    ok(verbose.join("\n").includes("/usr/bin/node"), "--verbose shows passing quiet checks");
    console.log(`receipt: ${n} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
