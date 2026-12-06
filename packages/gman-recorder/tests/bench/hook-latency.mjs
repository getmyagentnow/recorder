#!/usr/bin/env node
// Hook latency against the stated budget. Runs each of the seven hooks exactly
// the way Claude Code does: `sh -c '<installed command>'` with a JSON payload on
// stdin, measured from spawn to exit. Two conditions:
//   up    the recorder is running (the normal path)
//   down  the recorder is not running, so the hook also asks for a restart
// Budget (p95): 150 ms per hook while up, 200 ms on the restart path, and
// SessionEnd within 300 ms (Claude Code gives all SessionEnd hooks 1.5 s).
// Hooks are installed async, so this is background CPU per tool call, not time
// Claude waits; the budget keeps that cost small.
//
// Usage: node tests/bench/hook-latency.mjs [--runs 200] [--out results.json]
// Everything happens under a temp HOME; exits 1 if any p95 is over budget.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "../../dist/gman.js");
const args = process.argv.slice(2);
const RUNS = Number(args[args.indexOf("--runs") + 1]) || 200;
// Each "down" run waits for the previous restart to land and kills it (about 1 s
// per run outside the timed window), so that condition uses fewer runs.
const RUNS_DOWN = Number(args.includes("--runs-down") ? args[args.indexOf("--runs-down") + 1] : 50);
const OUT = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;
const BUDGET = { up: 150, down: 200, SessionEnd: 300 };

const root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-bench-"));
const home = path.join(root, "home");
const proj = path.join(root, "proj");
fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
fs.mkdirSync(proj);
execFileSync("git", ["init", "-q", proj]);
const env = { PATH: process.env.PATH, HOME: home, TERM: "dumb" };
execFileSync(process.execPath, [dist, "init", "--yes"], { cwd: proj, env, stdio: "ignore" });

const settings = JSON.parse(fs.readFileSync(path.join(proj, ".claude", "settings.local.json"), "utf8"));
const commandFor = (event) => settings.hooks[event][0].hooks[0].command;
const EVENTS = Object.keys(settings.hooks);
const sid = "bench-" + Date.now();
const payload = (event, i) =>
  JSON.stringify({
    session_id: sid,
    transcript_path: path.join(home, ".claude", "projects", "x", `${sid}.jsonl`),
    cwd: proj,
    hook_event_name: event,
    tool_name: "Bash",
    tool_use_id: `toolu_${i}`,
    tool_input: { command: "ls -la src && git status --short", description: "List files and check git status" },
    tool_response: { stdout: "x".repeat(2048), stderr: "", interrupted: false },
  });

function once(event, i) {
  return new Promise((resolve, reject) => {
    const t0 = process.hrtime.bigint();
    const child = spawn("sh", ["-c", commandFor(event)], { cwd: proj, env, stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, code }));
    child.stdin.end(payload(event, i));
  });
}
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

const gman = path.join(home, ".gman");
const hbFresh = () => {
  try {
    return Date.now() - fs.statSync(path.join(gman, "heartbeat.json")).mtimeMs < 2000;
  } catch {
    return false;
  }
};
/** Wait for any restart the previous run requested to finish, then take the recorder down hard. */
async function forceDown() {
  const t0 = Date.now();
  while (!hbFresh() && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 150)); // let the starting process release its lock
  try {
    const pid = JSON.parse(fs.readFileSync(path.join(gman, "daemon.pid"), "utf8")).pid;
    process.kill(pid, "SIGKILL");
  } catch {}
  fs.rmSync(path.join(gman, "heartbeat.json"), { force: true });
  fs.rmSync(path.join(gman, "state", "autostart-attempt"), { force: true });
}

async function measure(condition) {
  const rows = {};
  const runs = condition === "down" ? Math.min(RUNS, RUNS_DOWN) : RUNS;
  for (const event of EVENTS) {
    const times = [];
    for (let i = 0; i < runs; i++) {
      if (condition === "down") await forceDown(); // every run takes the restart branch
      const r = await once(event, i);
      if (r.code !== 0) throw new Error(`${event} exited ${r.code}`);
      times.push(r.ms);
    }
    rows[event] = { p50: +pct(times, 50).toFixed(1), p95: +pct(times, 95).toFixed(1), p99: +pct(times, 99).toFixed(1), max: +Math.max(...times).toFixed(1) };
  }
  return rows;
}

const results = { node: process.version, platform: `${process.platform}-${process.arch}`, runs_per_event: { up: RUNS, down: Math.min(RUNS, RUNS_DOWN) }, budget_ms_p95: BUDGET };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function cleanup() {
  // The last "down" run asked for a restart; let it land, then stop and remove.
  await sleep(3000);
  for (let i = 0; i < 3; i++) {
    try {
      execFileSync(process.execPath, [dist, "uninstall", "--purge"], { cwd: proj, env: { ...env, GMAN_NO_AUTOSTART: "1" }, stdio: "ignore" });
      break;
    } catch {
      await sleep(1000);
    }
  }
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch {
      await sleep(500);
    }
  }
}
try {
  results.up = await measure("up");
  results.down = await measure("down");
} finally {
  await cleanup();
}

const over = [];
for (const cond of ["up", "down"]) {
  for (const [event, r] of Object.entries(results[cond])) {
    const limit = event === "SessionEnd" ? Math.max(BUDGET.SessionEnd, BUDGET[cond]) : BUDGET[cond];
    if (r.p95 > limit) over.push(`${cond} ${event} p95 ${r.p95}ms > ${limit}ms`);
  }
}
results.over_budget = over;
const text = JSON.stringify(results, null, 2);
if (OUT) fs.writeFileSync(OUT, text + "\n");
console.log(text);
if (over.length) {
  console.error("OVER BUDGET:\n  " + over.join("\n  "));
  process.exit(1);
}
