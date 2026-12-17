// `gman last`: the session receipt, built from synthetic stripped activities, and
// the plain `doctor` renderer. No real session data.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReceipt, renderReceipt, renderMarkdown, modelName, clock, ANSI, PLAIN } from "./receipt.ts";
import { summarize, byTime, renderHtml } from "./viewer.ts";
import { renderChecks, scopeCheck, type Check } from "./doctor.ts";
import { ensureLayout } from "../runtime/paths.ts";
import { defaultRegistry } from "../adapter/registry.ts";
import { dispatch, EXIT, type CliContext } from "../cli/dispatch.ts";
import { useColor } from "../cli/init-commands.ts";
import { parseCommand, isParseError } from "../cli/parse.ts";
import { setDeliveryTarget } from "../delivery/state.ts";
import { writeSinksConfig } from "../delivery/sinks-config.ts";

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
ok(r.failed.length === 1 && r.failed[0].outcome === "failed", "a tool error is a failure");
ok(r.stopped.map((p) => p.outcome).join() === "interrupted,denied", "an interrupt and a denial are stops, not failures");
ok(JSON.stringify(r.changed) === JSON.stringify([{ file: "calc.py", verb: "edited" }, { file: "summary.md", verb: "written" }]), "changed files: Edit/Write targets, first verb wins, denied writes excluded");
ok(r.unnamed_edits === 0, "every edit here has a path");
ok(r.read.join() === "note.txt,calc.py" && r.searched.join() === ".", "reads and searches are listed");
ok(r.model.calls === 4 && r.model.models.join() === "claude-haiku-5-5", "model calls and models");
ok(r.subagents.length === 1 && r.subagents[0].tool_calls === 1 && r.subagents[0].duration_ms === 2900, "a summarized subagent counts once");
ok(!("summary" in r), "the receipt doesn't carry a second copy of the summary");

const text = renderReceipt(r, "gman", PLAIN, LATER).join("\n");
ok(text.includes("14 s · $0.0028"), "header: elapsed and cost");
ok(text.includes("1 command failed · 2 stopped · changed 2 files"), "headline counts failures and stops apart");
ok(text.includes(`  Failed    ${clock(at(5))}  Bash  20 ms`), "a failure row: time, tool, duration");
ok(text.includes(`  Stopped   ${clock(at(6))}  Bash interrupted`), "stops get their own heading");
ok(text.includes(`${clock(at(8))}  Write secrets.env denied`), "a denied call names its target");
ok(text.includes("Changed   calc.py (edited) · summary.md (written)"), "changed row");
ok(text.includes("Read      note.txt, calc.py · searched ."), "read row");
ok(/Model     4 calls · Haiku 5\.5 · 80\.6k in \(99% cached\) · 480 out/.test(text), "model row: calls, model, input with cached share, output");
ok(text.includes("Subagent  general-purpose · 2.9 s · 1 tool call"), "subagent row");
ok(text.includes("gman open") && text.includes("gman last --md"), "points at the timeline and the PR note");
ok(!/recogni[sz]ed|metadata|verified|as reported|not recorded|\x1b\[/i.test(text), "plain voice, no hedges, no color codes without a terminal");
ok(renderReceipt(r, "gman", ANSI, LATER).join("\n").includes("\x1b[31m1 command failed"), "on a terminal, failures are red");

// A clean session.
const clean = buildReceipt("s-2", [act("prompt.submit", 0), llm(1, 0.01), tool(2, "Read", "success", { target: "a.ts" })], LATER);
const cleanText = renderReceipt(clean, "gman", PLAIN, LATER).join("\n");
ok(cleanText.includes("no failures · no file edits") && !cleanText.includes("Failed"), "nothing failed, no edits: said plainly");
ok(cleanText.includes("$0.01"), "costs of a cent and more show two decimals");

// Edits the record has no path for: MultiEdit (no target from the normalizer) and redacted paths.
const unnamed = buildReceipt("s-6", [llm(0, 0.001), tool(1, "MultiEdit", "success"), tool(2, "Write", "success", { target: "[REDACTED]" }), tool(3, "Edit", "success", { target: "[REDACTED]" }), tool(4, "Edit", "success", { target: "a.ts" })], LATER);
ok(unnamed.changed.length === 1 && unnamed.unnamed_edits === 3, "redacted paths are never merged into one file; edits without a path are counted");
const unnamedText = renderReceipt(unnamed, "gman", PLAIN, LATER).join("\n");
ok(unnamedText.includes("changed 1 file · 3 more edits without a path"), "headline counts edits without a path");
ok(unnamedText.includes("Changed   a.ts (edited) · 3 edits without a path"), "changed row counts them too");
ok(!unnamedText.includes("[REDACTED]"), "the redaction marker is never shown as a file");
const onlyMulti = renderReceipt(buildReceipt("s-7", [llm(0, 0.001), tool(1, "MultiEdit", "success")], LATER), "gman", PLAIN, LATER).join("\n");
ok(onlyMulti.includes("no failures · 1 file edit without a path") && !onlyMulti.includes("no file edits"), "a MultiEdit-only session is not reported as editing nothing");
ok(renderMarkdown(unnamed, "gman", LATER).includes("- Changed: `a.ts` (edited), 3 more edits without a path"), "PR note counts them");

// Long failure lists are capped, in the terminal and in the PR note.
const many = buildReceipt("s-8", [llm(0, 0.001), ...Array.from({ length: 9 }, (_, i) => tool(1 + i, "Bash", "failure", { error_kind: "tool_error" }))], LATER);
const manyText = renderReceipt(many, "gman", PLAIN, LATER);
ok(manyText.filter((l) => / Bash  12 ms$/.test(l)).length === 6 && manyText.some((l) => l.trim() === "+3 more"), "terminal: six failure rows, then +3 more");
ok(renderMarkdown(many, "gman", LATER).some((l) => l.startsWith("- Failed: ") && l.endsWith(", +3 more")), "PR note: capped the same way");

// Hooks only, no telemetry.
const hooksOnly = renderReceipt(buildReceipt("s-3", [tool(0, "Bash", "success"), tool(3, "Read", "success", { target: "x" })], LATER), "npx @gman-ai/recorder", PLAIN, LATER).join("\n");
ok(hooksOnly.includes("Model     no telemetry for this session · npx @gman-ai/recorder doctor"), "no model calls: points at doctor");
ok(!/\$\d/.test(hooksOnly.split("\n")[1]), "no cost in the header without telemetry");

// Still recording.
const rec = buildReceipt("s-1", SESSION.slice(0, 9), T0 + 11_000);
ok(rec.state === "recording", "newest activity under 30 s old: recording");
const recText = renderReceipt(rec, "gman", PLAIN, T0 + 11_000).join("\n");
ok(recText.includes(`Recording · started ${clock(at(0), false)} · last event 5 s ago`), "recording header");
ok(recText.includes("So far: 1 command failed · 1 stopped · changed 1 file · $0.0007"), "recording headline");
ok(!recText.includes("Model ") && recText.includes("gman open"), "recording: short form, points at open");
const recMd = renderMarkdown(rec, "gman", T0 + 11_000).join("\n");
ok(recMd.startsWith("Recording · started") && recMd.includes("`gman last --md` again") && !recMd.includes("**Agent session**"), "--md while recording: the short message, not a PR note");

// Only the start.
const start = buildReceipt("s-4", [act("session.start", 0), act("prompt.submit", 1)], LATER);
ok(start.state === "start_only", "no tool or model calls: start only");
const startText = renderReceipt(start, "gman", PLAIN, LATER).join("\n");
ok(startText.includes("Ended after the first prompt.") && startText.includes("gman doctor"), "start only: says what happened, points at doctor");
ok(renderMarkdown(start, "gman", LATER).join("\n") === startText.trim(), "--md for a start-only session prints the terminal's message");
ok(renderReceipt(buildReceipt("s-5", [act("session.start", 0)], LATER), "gman", PLAIN, LATER).join("\n").includes("Ended right after it started."), "no prompt at all");

// Times are compared as instants: "…:00Z" and "…:00.500Z" order by value, not by string.
const mixed = [act("llm.request", null, { occurred_at: "2026-01-05T15:30:00.500Z", observed_at: null, llm: { model: "m", cost_usd: 0 } }), act("tool.call", null, { occurred_at: "2026-01-05T15:30:00Z", observed_at: null, execution_status: "success", tool: { name: "Read", is_mcp: false } })];
const ms = summarize("s-9", mixed);
ok(ms.first_at === "2026-01-05T15:30:00Z" && ms.last_at === "2026-01-05T15:30:00.500Z", "first and last by instant");
ok(buildReceipt("s-9", mixed, LATER).elapsed_ms === 500, "elapsed is never negative across timestamp formats");
ok([act("x", null), ...mixed].sort(byTime)[2].occurred_at === null, "undated activities sort last");

// The PR note.
const md = renderMarkdown(r, "gman", LATER).join("\n");
ok(md.startsWith("**Agent session** · Claude Code · Haiku 5.5 · 14 s · $0.0028"), "PR note header");
ok(md.includes(`- Failed: Bash at ${clock(at(5))}\n`), "PR note failures");
ok(md.includes(`- Stopped: Bash (interrupted) at ${clock(at(6))}, Write \`secrets.env\` (denied) at ${clock(at(8))}`), "PR note stops");
ok(md.includes("- Changed: `calc.py` (edited), `summary.md` (written)"), "PR note changes");
ok(md.includes("- 9 tool calls, 4 model calls, 1 subagent") && md.endsWith("<sub>Recorded by GMAN</sub>"), "PR note counts and signature");
ok(!/metadata|recogni[sz]ed/i.test(md), "PR note carries no disclaimers");

// Risk flags: what to look at first.
{
  const flagged = [
    act("session.start", 0, { session: { session_source: "startup", cwd_present: true, duplicates_collapsed: 0 } }),
    llm(1, 0.001),
    tool(2, "Edit", "success", { target: ".github/workflows/ci.yml", flags: ["edits_ci"] }),
    tool(3, "Edit", "success", { target: ".github/workflows/ci.yml", flags: ["edits_ci"] }),
    tool(4, "Bash", "failure", { error_kind: "tool_error", flags: ["force_push"] }),
    tool(5, "Bash", "success", { flags: ["deletes_files", "not_a_flag_yet"] }),
    tool(6, "Write", "denied", { target: ".env", flags: ["edits_secrets"] }),
  ];
  const v = buildReceipt("s-f", flagged, LATER);
  assert.deepStrictEqual(v.review.map((x) => [x.flag, x.target ?? null, x.times, x.outcome]), [["deletes_files", null, 1, "ran"], ["force_push", null, 1, "failed"], ["edits_ci", ".github/workflows/ci.yml", 2, "ran"]]);
  n++;
  const t = renderReceipt(v, "gman", PLAIN, LATER);
  ok(t[2].startsWith("3 to review · "), "the headline leads with how many things to review");
  ok(t.findIndex((l) => l.includes("Review ")) < t.findIndex((l) => l.includes("Failed ")), "review comes before failures");
  ok(t.some((l) => l.endsWith("edit CI config ×2 .github/workflows/ci.yml")) && t.some((l) => l.endsWith("force push (failed)")), "rows name the action, the file, repeats and failure");
  ok(!t.join("\n").includes("secrets"), "a denied call never ran, so it isn't up for review");
  ok(renderMarkdown(v, "gman", LATER)[1].startsWith("- **Review:** recursive delete at "), "PR note: review comes first");
  ok(renderHtml(summarize("s-f", flagged), flagged).includes('<span class="flag">recursive delete</span>'), "the timeline marks flagged calls");
  const review = (...acts: any[]) => buildReceipt("s-f", [...flagged.slice(0, 2), ...acts], LATER).review.map((x) => x.outcome);
  assert.deepStrictEqual(review(tool(2, "Bash", "unknown", { flags: ["force_push"] }), tool(3, "Bash", "failure", { flags: ["force_push"] })), ["unknown"]);
  assert.deepStrictEqual(review(tool(2, "Bash", "failure", { flags: ["force_push"] }), tool(3, "Bash", "success", { flags: ["force_push"] }), tool(4, "Bash", "unknown", { flags: ["force_push"] })), ["ran"]);
  n += 2;
  const hostile = "a`b\x1b[2K\nReview.env";
  const h = buildReceipt("s-f", [...flagged.slice(0, 2), tool(2, "Edit", "unknown", { target: hostile, flags: ["edits_secrets"] }), tool(3, "Edit", "failure", { target: hostile, error_kind: "tool_error" }), tool(4, "Write", "success", { target: hostile })], LATER);
  const shown = [...renderReceipt(h, "gman", PLAIN, LATER), ...renderMarkdown(h, "gman", LATER)];
  ok(shown.every((l) => !/[\u0000-\u001f]/.test(l)), "a file name can't write control characters or extra lines");
  ok(shown.some((l) => l.includes("edit a secrets file ``") && l.includes("`` (outcome unknown)")), "a backtick in a name stays in the code span; a call with no outcome says so");
  ok(h.review[0].target === hostile, "--json keeps the name as recorded");
  ok(r.review.length === 0 && !text.includes("eview") && !renderMarkdown(r, "gman", LATER).join("\n").includes("Review"), "a session with no flags says nothing about review");
}

// 0.2.0 records: command category and exit code on Bash calls, and the checks after the last
// edit. The rule itself is tested with activity-core (test/checks.test.ts); this checks that the
// receipt renders its result.
const v020 = (a: any) => ({ ...a, provenance: { ...a.provenance, normalizer_version: "0.2.0" } });
const with020 = SESSION.map((a: any) => v020(a.activity_type === "tool.call" && a.tool.name === "Bash" && a.tool.error_kind === "tool_error" ? { ...a, tool: { ...a.tool, command_category: "script", exit_code: 127 } } : a));
const r020 = buildReceipt("s-20", with020, LATER);
ok(r020.failed[0].category === "script" && r020.failed[0].exit_code === 127, "a 0.2.0 failure carries its category and exit code");
ok(JSON.stringify(r020.checks) === JSON.stringify({ state: "none", categories: [] }), "edits and no check after the last one");
const t020 = renderReceipt(r020, "gman", PLAIN, LATER).join("\n");
ok(t020.includes(`  Failed    ${clock(at(5))}  Bash  script · exit 127  20 ms`), "failure row: category and exit code");
ok(t020.includes("1 command failed · 2 stopped · changed 2 files · untested after the last edit"), "headline says untested");
ok(!t020.includes("Tests "), "no separate Tests line: the headline says it once");
ok(renderReceipt(r020, "gman", ANSI, LATER).join("\n").includes("\x1b[31muntested after the last edit"), "untested is red on a terminal");
const md020 = renderMarkdown(r020, "gman", LATER).join("\n");
ok(md020.includes(`- Failed: Bash script · exit 127 at ${clock(at(5))}`) && md020.includes("- Untested after the last edit"), "PR note: category, exit code, untested");

const passed020 = buildReceipt("s-21", [...with020, v020(tool(13, "Bash", "success", { command_category: "test", exit_code: 0 }))], LATER);
const passedText = renderReceipt(passed020, "gman", PLAIN, LATER).join("\n");
ok(passedText.includes("· tests passed after the last edit"), "headline: passed");
ok(renderReceipt(passed020, "gman", ANSI, LATER).join("\n").includes("\x1b[32mtests passed after the last edit"), "passed is green on a terminal");
ok(renderMarkdown(passed020, "gman", LATER).includes("- Tests passed after the last edit"), "PR note: passed");

const edits020 = buildReceipt("s-27", [act("prompt.submit", 0), llm(1, 0.001), tool(2, "Edit", "success", { target: "a.ts" })].map(v020), LATER);
ok(renderReceipt(edits020, "gman", PLAIN, LATER).join("\n").includes("changed 1 file · untested after the last edit"), "an edits-only 0.2.0 session (no commands at all) is untested");

const hostile = buildReceipt("s-28", [v020(tool(1, "Edit", "success", { target: "a.ts" })), v020(tool(2, "Bash", "failure", { error_kind: "tool_error", command_category: "\u001b[2Jtest", exit_code: 999 }))], LATER);
ok(hostile.failed[0].category === undefined && hostile.failed[0].exit_code === undefined, "an unknown category or out-of-range exit code never reaches the terminal");
ok(!renderReceipt(hostile, "gman", PLAIN, LATER).join("\n").includes("\u001b[2J"), "no raw escape sequence from a record is printed");

ok(r.checks === null && !text.includes("after the last edit") && !md.includes("after the last edit"), "sessions recorded before 0.2.0 read exactly as before");
const stamped010 = (a: any) => ({ ...a, provenance: { ...a.provenance, normalizer_version: "0.1.0" } });
const rec020 = buildReceipt("s-29", [tool(1, "Edit", "success", { target: "a.ts" }), tool(2, "Bash", "success", { command_category: "test", exit_code: 0 })].map(stamped010), LATER);
ok(rec020.checks?.state === "passed", "recorder 0.2.0 (categories, normalizer still 0.1.0) gets a verdict");
const old010 = buildReceipt("s-30", [tool(1, "Edit", "success", { target: "a.ts" }), tool(2, "Bash", "success")].map(stamped010), LATER);
ok(old010.checks === null, "a 0.1.0 session without categories makes no claim");

ok(modelName("claude-haiku-5-5") === "Haiku 5.5" && modelName("claude-opus-4-1-20250805") === "Opus 4.1" && modelName("claude-sonnet-4-20250514") === "Sonnet 4" && modelName("gpt-x") === "gpt-x", "model names");

// ---------- parsing ----------
const p = (a: string[]) => parseCommand(a);
ok(!isParseError(p(["last"])) && (p(["last", "--md"]) as any).md === true && (p(["last", "--json"]) as any).json === true, "last, last --md, last --json");
ok(isParseError(p(["last", "--md", "--json"])) && isParseError(p(["last", "abc"])) && isParseError(p(["last", "--md", "--md"])), "last rejects extra arguments");
ok((p(["doctor", "--verbose"]) as any).verbose === true && isParseError(p(["doctor", "--verbose", "--verbose"])) && isParseError(p(["doctor", "--quiet"])), "doctor --verbose");

// ---------- color ----------
const colorCtx = (tty: boolean, env: Record<string, string>) => ({ io: { out() {}, err() {}, isStdoutTTY: tty }, env }) as unknown as CliContext;
ok(useColor(colorCtx(true, {})) && !useColor(colorCtx(false, {})), "color only on a terminal");
ok(!useColor(colorCtx(true, { NO_COLOR: "1" })) && !useColor(colorCtx(true, { TERM: "dumb" })) && useColor(colorCtx(true, { NO_COLOR: "" })), "NO_COLOR (non-empty) and TERM=dumb turn it off, read from the command's environment");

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
    ok((await dispatch(["last"], c.ctx)) === EXIT.OK && c.out.join("\n").includes("1 command failed"), "last shows the newest session");
    c = io();
    await dispatch(["last", "--json"], c.ctx);
    const j = JSON.parse(c.out[0]);
    ok(j.session_id === "newer-session" && j.failed.length === 1 && j.stopped.length === 2 && j.tool_calls === 9 && !("summary" in j), "--json: the receipt as data, one shape");
    c = io();
    await dispatch(["last", "--md"], c.ctx);
    ok(c.out[0].startsWith("**Agent session**"), "--md: the PR note");

    // Sessions configured to go elsewhere: say where, and never show the leftover local files.
    setDeliveryTarget(L, { kind: "external", id: "https://api.example.test" });
    c = io();
    ok((await dispatch(["last"], c.ctx)) === EXIT.ERROR, "cloud target: exit 1");
    let said = c.out.join("\n");
    ok(said.includes("aren't kept here") && said.includes("https://api.example.test") && said.includes("gman status") && !said.includes("command failed"), "cloud target: says where sessions go, ignores stale local files");
    setDeliveryTarget(L, { kind: "local" });
    writeSinksConfig(L, { version: 1, sinks: [{ id: "warehouse", type: "postgres", url_env: "GMAN_SINK_WAREHOUSE_URL", schema: "gman" }] });
    c = io();
    ok((await dispatch(["last"], c.ctx)) === EXIT.ERROR, "postgres-only sinks: exit 1");
    said = c.out.join("\n");
    ok(said.includes("Postgres (sink warehouse)") && said.includes("gman open --from warehouse") && !said.includes("command failed"), "postgres-only sinks: points at open --from");
    writeSinksConfig(L, { version: 1, sinks: [{ id: "local", type: "file" }, { id: "warehouse", type: "postgres", url_env: "GMAN_SINK_WAREHOUSE_URL", schema: "gman" }] });
    c = io();
    ok((await dispatch(["last"], c.ctx)) === EXIT.OK && c.out.join("\n").includes("1 command failed"), "a file sink alongside others: the local receipt");

    // ---------- doctor rendering ----------
    const checks: Check[] = [
      { status: "ok", label: "node", detail: "/usr/bin/node", quiet: true },
      { status: "fail", label: "recorder", detail: "not running", fix: "gman start" },
      { status: "ok", label: "telemetry in", name: "Claude Code telemetry", detail: "arriving, last 3s ago" },
      { status: "warn", label: "gaps", name: "downtime", detail: "down for a while", fix: "gman start" },
      { status: "ok", label: "delivery", name: "sessions", detail: "2 kept on this machine" },
      scopeCheck({ version: 1, scope: "project", otel: { state: "user-settings" }, node_path: "/n", projects: ["/p"], files: [] }),
    ];
    const lines: string[] = [];
    const counts = renderChecks(checks, { out: (s) => lines.push(s) });
    const doc = lines.join("\n");
    ok(counts.failed === 1 && counts.warned === 1, "renderChecks counts failures and warnings");
    ok(!doc.includes("/usr/bin/node"), "a passing quiet check is hidden");
    ok(/^  FAIL  recorder +not running$/m.test(doc) && /fix: gman start/.test(doc), "a failure keeps its row and its fix");
    ok(/^  ok    Claude Code telemetry +arriving/m.test(doc), "a check's name is what shows");
    ok(/^  warn  downtime /m.test(doc) && /^  ok    sessions +2 kept on this machine$/m.test(doc), "plain names: downtime, sessions");
    ok(/^        scope +this project only \(\/p\)$/m.test(doc), "info rows have no mark");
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
