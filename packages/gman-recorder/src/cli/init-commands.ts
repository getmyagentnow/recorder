// CLI handlers for the one-command setup flow: init, open, delivery, the
// init-aware parts of uninstall/doctor, and starting the recorder from a hook.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { CliContext } from "./dispatch.ts";
import type { Plan } from "./parse.ts";
import { RECORDER_VERSION } from "./version.ts";
import { runInit, runInitUninstall, autostartMarker, InitError } from "../init/init.ts";
import { initChecks, renderChecks, receiverGapsPath, scopeCheck, type Check } from "../init/doctor.ts";
import { detectClaudeCode, userSettingsPath } from "../init/claude-config.ts";
import { listSessions, loadActivities, summarize, writeView, openInBrowser } from "../init/viewer.ts";
import { buildReceipt, renderReceipt, renderMarkdown, ANSI, PLAIN } from "../init/receipt.ts";
import { readManifest } from "../runtime/manifest.ts";
import { lstatSafe } from "../runtime/secure-io.ts";
import { withWriterLock } from "../runtime/lock.ts";
import { readDeliveryTarget, setDeliveryTarget, type TargetConfig } from "../delivery/state.ts";
import { setForwarding, resolveForwarding } from "../consent/forwarding.ts";
import { login, resolveCredential, enrollFromStdin } from "../auth/credentials.ts";
import { daemonState, stopRunningDaemon, startDetachedUnderLock, HEARTBEAT_FRESH_MS } from "../daemon/control.ts";
import { stableLauncherPath } from "../lifecycle/promote.ts";
import { capturePaths } from "../delivery/bridge.ts";
import { clearWorkerPause } from "../delivery/sinks-status.ts";
import { readSinksConfig, writeSinksConfig, readEnvFile } from "../delivery/sinks-config.ts";
import { connect, classifyPgError } from "../../../gman-hooks/src/delivery/sinks/postgres-sink.ts";

export const DEFAULT_CLOUD_GATEWAY = "https://api.getmyagentnow.com";
const EXIT = { OK: 0, ERROR: 1, USAGE: 2, RUNTIME: 3 } as const;

/** How the user invoked us, for printing follow-up commands they can paste. */
export function invocation(env: NodeJS.ProcessEnv, argv1: string | undefined = process.argv[1]): string {
  if (env.npm_command === "exec" || (argv1 && argv1.includes(`${path.sep}_npx${path.sep}`))) return "npx @gman-ai/recorder";
  return "gman";
}

const tilde = (p: string, env: NodeJS.ProcessEnv) => (env.HOME && p.startsWith(env.HOME + path.sep) ? "~" + p.slice(env.HOME.length) : p);

export async function cmdInit(plan: Plan, ctx: CliContext): Promise<number> {
  const io = ctx.io;
  if (!ctx.selfArtifact) {
    io.err("init: no distribution artifact available in this invocation");
    return EXIT.USAGE;
  }
  const inv = invocation(ctx.env);
  const claude = detectClaudeCode(ctx.env);
  if (!claude) io.err("warning: Claude Code wasn't found on PATH. GMAN will still be set up; install Claude Code from https://code.claude.com/docs/en/setup to record sessions.");

  if (!plan.yes && ctx.io.confirm) {
    io.out("GMAN will:");
    io.out(plan.userScope ? `  - add 7 capture hooks to ${tilde(userSettingsPath(ctx.env), ctx.env)} (every project)` : "  - add 7 capture hooks to this project's .claude/settings.local.json (your own settings, not the shared file)");
    if (!plan.noOtel) io.out(`  - point Claude Code's telemetry (logs only) at a local receiver, in ${tilde(userSettingsPath(ctx.env), ctx.env)}`);
    io.out(`  - install the recorder in ${tilde(ctx.L.root, ctx.env)} and start it`);
    io.out("Originals are backed up; `gman uninstall` puts them back.");
    if (!(await ctx.io.confirm("Continue? [Y/n] "))) {
      io.out("nothing changed");
      return EXIT.OK;
    }
  }

  if (plan.cloud) {
    const rc = await configureCloud(plan, ctx);
    if (rc !== EXIT.OK) return rc;
  }

  const r = await runInit({ L: ctx.L, env: ctx.env, cwd: ctx.cwd ?? process.cwd(), artifactPath: ctx.selfArtifact, version: RECORDER_VERSION, scope: plan.userScope ? "user" : "project", otel: !plan.noOtel, start: !plan.noStart, ...(ctx.__selfTest ? { selfTest: ctx.__selfTest } : {}) });

  io.out(`GMAN recorder ${RECORDER_VERSION}${r.upgradedFrom ? ` (updated from ${r.upgradedFrom})` : ""}${claude ? ` for Claude Code ${claude}` : ""}`);
  io.out(`  hooks      ${r.hooksAdded ? `${r.hooksAdded} added to` : "already in"} ${tilde(r.hooksFile, ctx.env)}`);
  if (r.hooksFileGit === "tracked") io.out(`             note: ${path.relative(r.project!, r.hooksFile)} is committed in this repository; the hooks name paths on this machine, so keep it out of commits`);
  else if (r.hooksFileGit === "not-ignored") io.out(`             note: add ${path.relative(r.project!, r.hooksFile)} to .gitignore; the hooks name paths on this machine`);
  if (r.otel.state === "user-settings") io.out(`  telemetry  logs → 127.0.0.1:${r.port} (set in ${tilde(r.userSettingsFile, ctx.env)})`);
  else io.out(`  telemetry  not changed: ${r.otel.reason}. Tool calls are still captured from hooks.`);
  if (r.daemon) io.out(r.daemon.ok ? `  recorder   running (pid ${r.daemon.pid})` : `  recorder   not started: ${r.daemon.error}. It starts on the next Claude Code hook, or run: ${inv} start`);
  const target = readDeliveryTarget(ctx.L);
  io.out(target.kind === "external" ? `  data       sent to ${target.id}` : `  data       stays on this machine (${tilde(path.join(ctx.L.root, "sessions"), ctx.env)})`);
  io.out("");
  if (target.kind === "external") io.out(`Next: start Claude Code${r.project ? " in this project" : ""}, then run \`${inv} status\` for the link to your session.`);
  else io.out(`Next: start Claude Code${r.project ? " in this project" : ""}, then run \`${inv} last\` to see what it did.`);
  return EXIT.OK;
}

async function configureCloud(plan: Plan, ctx: CliContext): Promise<number> {
  let key: string | null = null;
  if (plan.stdinMode === "required") {
    if (ctx.io.stdin == null) {
      ctx.io.err("--key-stdin: no key on stdin");
      return EXIT.USAGE;
    }
    key = enrollFromStdin(ctx.io.stdin, { isTTY: !!ctx.io.isStdinTTY });
  } else if (!resolveCredential(ctx.L, ctx.env).valid) {
    if (!ctx.io.promptSecret) {
      ctx.io.err("--cloud needs an API key: pipe it with --key-stdin, or run interactively. Create one at https://getmyagentnow.com/cockpit/dev/keys");
      return EXIT.USAGE;
    }
    key = (await ctx.io.promptSecret("GMAN API key (from https://getmyagentnow.com/cockpit/dev/keys, hidden): ")).trim();
  }
  if (key) login(ctx.L, key);
  setDeliveryTarget(ctx.L, { kind: "external", id: plan.gateway ?? DEFAULT_CLOUD_GATEWAY });
  setForwarding(ctx.L, true);
  // With several sinks configured, cloud is one more of them.
  const sinks = readSinksConfig(ctx.L);
  if (sinks && !sinks.sinks.some((x) => x.type === "gateway")) {
    const id = sinks.sinks.some((x) => x.id === "cloud") ? "gman-cloud" : "cloud";
    sinks.sinks.push({ id, type: "gateway" });
    writeSinksConfig(ctx.L, sinks);
    ctx.io.out(`sinks:     added ${id} (GMAN cloud) alongside ${sinks.sinks.filter((x) => x.id !== id).map((x) => x.id).join(", ")}`);
  }
  return EXIT.OK;
}

export async function cmdInitUninstall(plan: Plan, ctx: CliContext): Promise<number> {
  const r = await runInitUninstall({ L: ctx.L, cwd: ctx.cwd ?? process.cwd(), all: !!plan.all, purge: !!plan.purge });
  for (const f of r.files) {
    const what = { restored: "restored to its original bytes", deleted: "removed (GMAN created it)", "removed-entries": "GMAN entries removed (the file changed since install, the rest is untouched)", unchanged: "nothing to remove" }[f.result];
    ctx.io.out(`settings:  ${tilde(f.path, ctx.env)}: ${what}${f.preservedEnv.length ? `; kept ${f.preservedEnv.join(", ")} (changed since install)` : ""}`);
  }
  if (r.remainingProjects.length) ctx.io.out(`still enrolled: ${r.remainingProjects.join(", ")}`);
  if (r.runtimeRemoved) {
    ctx.io.out(`recorder:  removed from ${tilde(ctx.L.root, ctx.env)}`);
    if (r.purged) ctx.io.out(`purged:    recorded sessions deleted`);
    else {
      if (r.rawRemoved) ctx.io.out("removed:   raw hook and telemetry payloads (they can contain file contents and command output)");
      ctx.io.out(`kept:      recorded sessions in ${tilde(ctx.L.root, ctx.env)} (use --purge to delete them)`);
    }
  }
  return EXIT.OK;
}

/**
 * `doctor` for installs made by `gman init`: plain checks, a fix under each problem.
 * `details` holds the low-level state lines, printed only with --verbose.
 */
export function cmdInitDoctor(ctx: CliContext, opts: { verbose: boolean; details: string[]; problems: Check[] }): number {
  const m = readManifest(ctx.L.manifestPath);
  if (!m?.init) return EXIT.OK;
  const inv = invocation(ctx.env);
  const io = ctx.io;
  io.out(`GMAN recorder ${RECORDER_VERSION}`);
  io.out("");
  const home = ctx.env.HOME;
  const short = (s: string) => (home && home.length > 1 ? s.split(home + "/").join("~/") : s);
  const { failed, warned } = renderChecks([...opts.problems, ...initChecks(ctx.L, m.init, ctx.env, inv), scopeCheck(m.init)], io, { verbose: opts.verbose, short });
  io.out("");
  if (failed || warned) io.out([failed ? `${failed} ${failed === 1 ? "failure" : "failures"}` : "", warned ? `${warned} ${warned === 1 ? "warning" : "warnings"}` : ""].filter(Boolean).join(", ") + ".");
  if (opts.verbose) {
    io.out("Details");
    for (const l of opts.details) io.out(l);
    io.out(`  claude:     ${detectClaudeCode(ctx.env) ?? "not found on PATH"}`);
  } else io.out(`Details:  ${inv} doctor --verbose`);
  return failed ? EXIT.ERROR : EXIT.OK;
}

/** Read sessions back from a postgres sink, through the same viewer. */
async function cmdOpenFromPostgres(plan: Plan, ctx: CliContext): Promise<number> {
  const spec = readSinksConfig(ctx.L)?.sinks.find((x) => x.id === plan.fromSink);
  if (!spec || spec.type !== "postgres") {
    ctx.io.err(spec ? `${plan.fromSink} isn't a postgres sink` : `no sink named ${plan.fromSink} (see: ${invocation(ctx.env)} sinks list)`);
    return EXIT.ERROR;
  }
  const url = readEnvFile(ctx.L).get(spec.url_env);
  if (!url) {
    ctx.io.err(`${spec.url_env} isn't in ~/.gman/.env`);
    return EXIT.ERROR;
  }
  const sql = connect(url, { connectTimeoutS: 10 });
  try {
    const t = `"${spec.schema}"`;
    let id: string | undefined;
    try {
      const rows = plan.sessionArg
        ? await sql.unsafe(`select session_id from ${t}.sessions where session_id like $1 || '%' or provider_session_id like $1 || '%' order by last_at desc nulls last limit 1`, [plan.sessionArg.toLowerCase()])
        : await sql.unsafe(`select session_id from ${t}.sessions order by last_at desc nulls last limit 1`);
      id = rows[0]?.session_id;
    } catch (e) {
      ctx.io.err(`couldn't read ${spec.id}: ${classifyPgError(e).reason}`);
      return EXIT.ERROR;
    }
    if (!id) {
      ctx.io.err(plan.sessionArg ? `no session in ${spec.id} matches '${plan.sessionArg}'` : `no sessions in ${spec.id} yet`);
      return EXIT.ERROR;
    }
    const acts = (await sql.unsafe(`select activity from ${t}.activities where session_id = $1`, [id])).map((r: any) => r.activity);
    const sum = summarize(id, acts);
    const html = writeView(ctx.L, sum, acts);
    if (plan.json) {
      ctx.io.out(JSON.stringify({ ...sum, html, source: spec.id }));
      return EXIT.OK;
    }
    ctx.io.out(`session ${sum.session_id} (from ${spec.id}): ${sum.activities} activities, ${sum.tool_calls} tool calls (${sum.tool_failures} failed), ${sum.llm_requests} model calls`);
    ctx.io.out(`view:    ${html}`);
    if (!plan.noOpen && !openInBrowser(html, ctx.env)) ctx.io.out("(open that file in a browser)");
    return EXIT.OK;
  } finally {
    await sql.end({ timeout: 2 }).catch(() => {});
  }
}

export async function cmdOpen(plan: Plan, ctx: CliContext): Promise<number> {
  if (plan.fromSink) return cmdOpenFromPostgres(plan, ctx);
  const sessions = listSessions(ctx.L);
  let pick = sessions[0];
  if (plan.sessionArg) {
    const arg = plan.sessionArg.toLowerCase();
    pick = sessions.find((s) => s.id.startsWith(arg)) ?? sessions.find((s) => summarize(s.id, loadActivities(s.file)).provider_session_id?.startsWith(arg))!;
  }
  if (!pick) {
    let target: TargetConfig | null = null;
    try {
      target = readDeliveryTarget(ctx.L);
    } catch {
      /* fall through */
    }
    if (target?.kind === "external") ctx.io.err(`sessions go to ${target.id}; run \`${invocation(ctx.env)} status\` for the cockpit link`);
    else ctx.io.err(plan.sessionArg ? `no recorded session matches '${plan.sessionArg}'` : "no sessions recorded yet. Start Claude Code in an enrolled project, use a tool or two, then try again.");
    return EXIT.ERROR;
  }
  const acts = loadActivities(pick.file);
  const sum = summarize(pick.id, acts);
  const html = writeView(ctx.L, sum, acts);
  if (plan.json) {
    ctx.io.out(JSON.stringify({ ...sum, html, file: pick.file, sessions_available: sessions.length }));
    return EXIT.OK;
  }
  ctx.io.out(`session ${sum.session_id}: ${sum.activities} activities, ${sum.tool_calls} tool calls (${sum.tool_failures} failed), ${sum.llm_requests} model calls`);
  ctx.io.out(`view:    ${html}`);
  if (!plan.noOpen && !openInBrowser(html, ctx.env)) ctx.io.out("(open that file in a browser)");
  return EXIT.OK;
}

/**
 * Where this machine's sessions go, from sinks.json or, without it, the delivery
 * target. `local` is true when a file sink writes them under ~/.gman/sessions.
 */
function sessionDestinations(ctx: CliContext): { local: boolean; elsewhere: string[] } {
  const inv = invocation(ctx.env);
  const sinks = readSinksConfig(ctx.L);
  if (sinks) {
    return {
      local: sinks.sinks.some((x) => x.type === "file"),
      elsewhere: sinks.sinks.flatMap((x) => (x.type === "gateway" ? [`GMAN cloud: the cockpit link is in \`${inv} status\``] : x.type === "postgres" ? [`Postgres (sink ${x.id}): \`${inv} open --from ${x.id}\``] : [])),
    };
  }
  const target = readDeliveryTarget(ctx.L);
  return target.kind === "external" ? { local: false, elsewhere: [`${target.id}: the cockpit link is in \`${inv} status\``] } : { local: true, elsewhere: [] };
}

/** Color only on a terminal, and never when NO_COLOR is set or TERM is dumb. */
export const useColor = (ctx: CliContext): boolean => !!ctx.io.isStdoutTTY && !ctx.env.NO_COLOR && ctx.env.TERM !== "dumb";

/** The receipt for the newest session recorded on this machine. */
export function cmdLast(plan: Plan, ctx: CliContext, now = Date.now()): number {
  const inv = invocation(ctx.env);
  let dest: ReturnType<typeof sessionDestinations>;
  try {
    dest = sessionDestinations(ctx);
  } catch (e) {
    ctx.io.err(`Can't tell where sessions go: ${e instanceof Error ? e.message : e}. Run \`${inv} doctor\`.`);
    return EXIT.ERROR;
  }
  if (!dest.local) {
    // Anything under ~/.gman/sessions is left over from an earlier setup, so it isn't shown.
    if (plan.json) ctx.io.out(JSON.stringify({ session: null, sessions_go_to: dest.elsewhere }));
    else {
      ctx.io.out("Sessions from this machine aren't kept here. They go to:");
      for (const d of dest.elsewhere) ctx.io.out(`  ${d}`);
    }
    return EXIT.ERROR;
  }
  const latest = listSessions(ctx.L)[0];
  if (!latest) {
    if (plan.json) ctx.io.out(JSON.stringify({ session: null }));
    else {
      ctx.io.out("No sessions yet on this machine.");
      ctx.io.out("Use Claude Code in a project where you ran init, then run this again.");
    }
    return EXIT.ERROR;
  }
  const r = buildReceipt(latest.id, loadActivities(latest.file), now);
  if (plan.json) {
    ctx.io.out(JSON.stringify(r));
    return EXIT.OK;
  }
  const lines = plan.md ? renderMarkdown(r, inv, now) : renderReceipt(r, inv, useColor(ctx) ? ANSI : PLAIN, now);
  for (const l of lines) ctx.io.out(l);
  return EXIT.OK;
}

async function restartIfRunning(ctx: CliContext): Promise<string> {
  const d = daemonState(ctx.L);
  if (d.state !== "running" && d.state !== "degraded") return "takes effect when the recorder next starts";
  return withWriterLock(ctx.L.lockFile, async () => {
    const stopped = await stopRunningDaemon(ctx.L);
    if (!stopped.ok) return `recorder failed to restart: ${stopped.error}`;
    const r = await startDetachedUnderLock(ctx.L, ctx.env);
    return r.ok ? `recorder restarted (pid ${r.pid})` : `recorder failed to restart: ${r.error}`;
  });
}

export async function cmdDeliveryTarget(plan: Plan, ctx: CliContext): Promise<number> {
  const arg = plan.targetArg!;
  setDeliveryTarget(ctx.L, arg === "local" ? { kind: "local" } : { kind: "external", id: arg });
  const t = readDeliveryTarget(ctx.L);
  ctx.io.out(`delivery target: ${t.kind === "external" ? t.id : "local (this machine)"}`);
  if (readSinksConfig(ctx.L)) ctx.io.out("note: sinks.json is in use, so this only sets the cloud gateway address its gateway sink uses. Manage destinations with: gman sinks list | add | remove");
  if (t.kind === "external") {
    if (!resolveForwarding(ctx.L, ctx.env).enabled) ctx.io.out("note: forwarding consent is off; enable it with: gman forwarding enable");
    if (!resolveCredential(ctx.L, ctx.env).valid) ctx.io.out("note: no valid API key enrolled; run: gman auth login");
  }
  ctx.io.out(await restartIfRunning(ctx));
  return EXIT.OK;
}

/**
 * Clear a delivery pause. Recorded activity stays queued through a pause; this
 * lets it flow again once the cause is fixed (new key, consent, compatible
 * gateway). The recorder is restarted so it re-reads its configuration.
 */
export async function cmdDeliveryResume(ctx: CliContext): Promise<number> {
  if (!lstatSafe(ctx.L.root)) {
    ctx.io.err("nothing installed");
    return EXIT.RUNTIME;
  }
  const was = daemonState(ctx.L);
  const wasRunning = was.state === "running" || was.state === "degraded";
  const res = await withWriterLock(ctx.L.lockFile, async () => {
    if (wasRunning) {
      const stopped = await stopRunningDaemon(ctx.L); // it would write its paused state back
      if (!stopped.ok) throw new Error(stopped.error);
    }
    // Every sink's worker: worker-state.json plus worker-state.<sink>.json.
    const reasons: string[] = [];
    for (const name of fs.readdirSync(ctx.L.root)) {
      if (!/^worker-state(\.[a-z][a-z0-9-]{0,31})?\.json$/.test(name)) continue;
      const was = clearWorkerPause(path.join(ctx.L.root, name));
      if (was) reasons.push(name === "worker-state.json" ? was : `${name.slice("worker-state.".length, -".json".length)}: ${was}`);
    }
    const prior = reasons.length ? { paused: true, pausedReason: reasons.join(", ") } : null;
    const dsFile = path.join(ctx.L.root, "delivery-state.json");
    let dsPaused = false;
    try {
      dsPaused = JSON.parse(fs.readFileSync(dsFile, "utf8"))?.status === "paused";
    } catch {
      /* absent */
    }
    if (dsPaused) fs.rmSync(dsFile, { force: true });
    const start = wasRunning || lstatSafe(autostartMarker(ctx.L)) ? await startDetachedUnderLock(ctx.L, ctx.env) : null;
    return { cleared: !!prior?.paused || dsPaused, reason: prior?.pausedReason, start };
  });
  ctx.io.out(res.cleared ? `delivery resumed${res.reason ? ` (was paused: ${res.reason})` : ""}` : "delivery was not paused");
  if (res.start) ctx.io.out(res.start.ok ? `recorder running (pid ${res.start.pid})` : `recorder failed to start: ${res.start.error}`);
  return EXIT.OK;
}

export function cmdDeliveryStatus(ctx: CliContext): number {
  const t = readDeliveryTarget(ctx.L);
  let ws: any = null;
  try {
    ws = JSON.parse(fs.readFileSync(path.join(ctx.L.root, "worker-state.json"), "utf8"));
  } catch {
    /* none yet */
  }
  ctx.io.out(`target:     ${t.kind === "external" ? t.id : t.kind === "local" ? "local (this machine)" : "loopback (development default)"}`);
  if (t.kind === "external") {
    ctx.io.out(`consent:    ${resolveForwarding(ctx.L, ctx.env).enabled ? "on" : "off"}`);
    const c = resolveCredential(ctx.L, ctx.env);
    ctx.io.out(`credential: ${c.source}${c.valid ? " (valid shape)" : c.present ? " (invalid)" : ""}`);
  }
  ctx.io.out(`worker:     ${ws ? (ws.paused ? `paused (${ws.pausedReason ?? "unknown"})` : "active") : "not started yet"}${ws ? `; delivered ${ws.delivered ?? 0}, retries ${ws.retries ?? 0}, set aside ${ws.quarantined ?? 0}` : ""}`);
  return ws?.paused ? EXIT.ERROR : EXIT.OK;
}

/**
 * Called by every hook after its record is journaled. If this install was made
 * by `gman init` and the recorder isn't running, start it in the background and
 * note the gap. Never waits, never throws, rate-limited to one attempt per 30s.
 */
export function maybeAutostart(ctx: CliContext): void {
  try {
    if (ctx.env.GMAN_NO_AUTOSTART === "1") return;
    const L = ctx.L;
    if (!lstatSafe(autostartMarker(L))) return;
    const now = Date.now();
    const hb = lstatSafe(path.join(L.root, "heartbeat.json"));
    if (hb && now - hb.mtimeMs <= HEARTBEAT_FRESH_MS && pidAlive(path.join(L.root, "daemon.pid"))) return;
    const attempt = path.join(L.stateDir, "autostart-attempt");
    const prev = lstatSafe(attempt);
    if (prev && now - prev.mtimeMs < 30_000) return;
    fs.writeFileSync(attempt, String(now), { mode: 0o600 });
    // An idle shutdown is expected and loses nothing; anything else is a gap.
    // The dead recorder's last heartbeat is the earliest it can have stopped.
    if (!lstatSafe(path.join(L.stateDir, "idle-exit"))) {
      const gap = hb ? { at_ms: now, last_alive_ms: Math.floor(hb.mtimeMs) } : { at_ms: now };
      fs.appendFileSync(receiverGapsPath(L), JSON.stringify(gap) + "\n", { mode: 0o600 });
    }
    const child = spawn(process.execPath, [stableLauncherPath(L), "start"], { detached: true, stdio: "ignore", env: { ...ctx.env, GMAN_HOME: L.root } });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* never fail a hook */
  }
}

/** A fresh heartbeat can outlive a killed daemon by a few seconds; check the process too. */
function pidAlive(pidFile: string): boolean {
  try {
    const pid = JSON.parse(fs.readFileSync(pidFile, "utf8"))?.pid;
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM"; // exists but not ours: treat as alive, never fight it
  }
}

/**
 * For init installs: stop the daemon after `idleMs` with no new journal records
 * or telemetry and nothing left to deliver. The next hook starts it again.
 */
export function idleWatch(ctx: CliContext, pendingCount: () => number, shutdown: () => void): NodeJS.Timeout | null {
  if (!readManifest(ctx.L.manifestPath)?.init) return null;
  const idleMs = Number(ctx.env.GMAN_IDLE_EXIT_MS) > 0 ? Number(ctx.env.GMAN_IDLE_EXIT_MS) : 60 * 60 * 1000;
  const started = Date.now();
  const lastActivity = () => {
    let m = started;
    for (const p of [capturePaths(ctx.L).journal, path.join(ctx.L.stateDir, "traffic.json")]) {
      const st = lstatSafe(p);
      if (st && st.mtimeMs > m) m = st.mtimeMs;
    }
    return m;
  };
  const t = setInterval(() => {
    if (Date.now() - lastActivity() >= idleMs && pendingCount() === 0) {
      clearInterval(t);
      shutdown();
    }
  }, Math.min(60_000, Math.max(1000, Math.floor(idleMs / 4))));
  t.unref();
  return t;
}

export { InitError };
