// `gman` CLI execution. A pure parser (parse.ts)
// produces the validated plan; `execute()` runs it. `dispatch()` parses then
// executes (for in-process callers/tests); the real entrypoint parses first,
// gates stdin/TTY + ensureLayout on the plan, then calls execute().
//
// Output never contains a secret: auth prints a masked reference/fingerprint,
// status/doctor print non-secret target ids and typed states only. Exit codes:
// 0 ok · 1 error · 2 usage · 3 managed-runtime.
import fs from "node:fs";
import type { GmanLayout } from "../runtime/paths.ts";
import type { AdapterRegistry } from "../adapter/registry.ts";
import { versionReport, RECORDER_VERSION } from "./version.ts";
import { revalidateInterpreter, ManagedRuntimeError } from "../runtime/node-interpreter.ts";
import { currentTarget, currentLauncher } from "../lifecycle/promote.ts";
import { installRecorder, uninstallRecorder } from "../lifecycle/compose.ts";
import { InstallError } from "../lifecycle/managed-runtime.ts";
import { Readable } from "node:stream";
import { runHook } from "../../../gman-hooks/src/hook/entry.ts";
import { Orchestrator } from "../../../gman-hooks/src/runtime/orchestrator.ts";
import { capturePaths, nodeNamespaceForRoot, resolveRecorderDelivery, describeDelivery, captureRootSafe, HOOK_PREFIX_BYTES } from "../delivery/bridge.ts";
import { withWriterLock } from "../runtime/lock.ts";
import { daemonState, startDetachedUnderLock, startForegroundUnderLock, runDaemonChild, stopDaemonCmd, waitForExit, DaemonControlError } from "../daemon/control.ts";
import { rotateStage, rotateFinalize, recoverRotation, rotationPhase } from "../lifecycle/rotate.ts";
import { rotationJournalPath, readTraffic, readAcceptedSecrets } from "../settings/rotation-adapters.ts";
import { readReceiverPort } from "../runtime/receiver-config.ts";
import { fingerprint as fpValue } from "../settings/secret-placement.ts";
import { login, logout, authStatus, enrollFromStdin, resolveCredential } from "../auth/credentials.ts";
import { setForwarding, resolveForwarding } from "../consent/forwarding.ts";
import { readDeliveryTarget, assembleDeliveryStatus, type CaptureState, type TargetConfig } from "../delivery/state.ts";
import type { Check } from "../init/doctor.ts";
import { lstatSafe } from "../runtime/secure-io.ts";
import { parseCommand, isParseError, type Plan } from "./parse.ts";
import { HealthChannel, journalWritable, type DaemonFactsSource } from "../health/channel.ts";
import { ENVELOPE_VERSION_SPOKEN, HEALTH_SCHEMA } from "../health/report.ts";
import { probeGateway, recordVerdicts, readVerdict, type CompatKey, type Coordinate } from "../health/compat.ts";
import { readInstallationId } from "../health/identity.ts";
import { readManifest } from "../runtime/manifest.ts";
import { cmdInit, cmdInitUninstall, cmdInitDoctor, cmdOpen, cmdLast, cmdDeliveryTarget, cmdDeliveryResume, cmdDeliveryStatus, maybeAutostart, idleWatch, invocation, InitError } from "./init-commands.ts";
import { cmdSinksAdd, cmdSinksRemove, cmdSinksList, cmdSinksTest, cmdSinksMigrate, cmdSinksSql } from "./sinks-commands.ts";
import { SinksConfigError, readSinksConfig } from "../delivery/sinks-config.ts";
import { classifyPgError } from "../../../gman-hooks/src/delivery/sinks/postgres-sink.ts";
import path from "node:path";

export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, RUNTIME: 3 } as const;

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
  stdin?: string; // populated by the entrypoint only for the auth-login --stdin plan
  stdinStream?: Readable; // populated by the entrypoint only for the hook plan (piped capture payload)
  isStdinTTY?: boolean; // the real tty fact, preserved through normalization
  isStdoutTTY?: boolean; // the real tty fact for stdout; color also checks NO_COLOR and TERM
  promptSecret?: (label: string) => Promise<string>; // set by the entrypoint only on a real TTY
  confirm?: (question: string) => Promise<boolean>; // set by the entrypoint only on a real TTY
}

export interface CliContext {
  L: GmanLayout;
  env: NodeJS.ProcessEnv;
  registry: AdapterRegistry;
  io: CliIO;
  /** Working directory for repo-scoped operations (install/uninstall settings enrollment). */
  cwd?: string;
  /** The running distribution artifact (entrypoint passes its own bundle path). */
  selfArtifact?: string;
  /** Test seam: overrides the staged self-test for install. */
  __selfTest?: (dir: string) => void;
}

/** Parse then execute — convenience for in-process callers and unit tests. */
export async function dispatch(argv: string[], ctx: CliContext): Promise<number> {
  const plan = parseCommand(argv);
  if (isParseError(plan)) {
    ctx.io.err(plan.error);
    if (plan.error.startsWith("unknown command")) printHelp(ctx.io);
    return EXIT.USAGE;
  }
  return execute(plan, ctx);
}

export async function execute(plan: Plan, ctx: CliContext): Promise<number> {
  try {
    switch (plan.op) {
      case "help":
        printHelp(ctx.io);
        return plan.helpExitOk ? EXIT.OK : EXIT.USAGE;
      case "version":
        return cmdVersion(plan, ctx);
      case "auth-login":
        return await cmdAuthLogin(plan, ctx);
      case "auth-logout":
        return cmdAuthLogout(ctx);
      case "auth-status":
        return cmdAuthStatus(ctx);
      case "forwarding-set":
      case "forwarding-status":
        return cmdForwarding(plan, ctx);
      case "status":
        return cmdStatus(plan, ctx);
      case "doctor":
        return await cmdDoctor(plan, ctx);
      case "install":
        return await cmdInstall(plan, ctx);
      case "uninstall":
        return await cmdUninstall(plan, ctx);
      case "hook":
        return await cmdHook(plan, ctx);
      case "pipeline":
        return await cmdPipeline(plan, ctx);
      case "start":
        return await cmdStart(plan, ctx);
      case "stop":
        return await cmdStop(ctx);
      case "restart":
        return await cmdRestart(ctx);
      case "daemon-child":
        return await cmdDaemonChild(plan, ctx);
      case "rotate-secret":
        return await cmdRotate(plan, ctx);
      case "init":
        return await cmdInit(plan, ctx);
      case "open":
        return await cmdOpen(plan, ctx);
      case "last":
        return cmdLast(plan, ctx);
      case "delivery-target":
        return await cmdDeliveryTarget(plan, ctx);
      case "delivery-resume":
        return await cmdDeliveryResume(ctx);
      case "sinks-list":
        return cmdSinksList(ctx);
      case "sinks-add":
        return await cmdSinksAdd(plan, ctx);
      case "sinks-remove":
        return await cmdSinksRemove(plan, ctx);
      case "sinks-test":
        return await cmdSinksTest(plan, ctx);
      case "sinks-migrate":
        return await cmdSinksMigrate(plan, ctx);
      case "sinks-sql":
        return cmdSinksSql(plan, ctx);
      case "delivery-status":
        return cmdDeliveryStatus(ctx);
      case "pending":
        ctx.io.err(`'${plan.pendingVerb}' is not available in this build yet`);
        return EXIT.RUNTIME;
    }
  } catch (e) {
    return mapError(e, ctx, plan);
  }
}

function mapError(e: unknown, ctx: CliContext, plan?: Plan): number {
  if (e instanceof SinksConfigError) {
    ctx.io.err(`sinks: ${e.message}`);
    return EXIT.ERROR;
  }
  // Sinks talk to user databases; an unexpected driver error could carry
  // connection details in its message, so only a typed reason is printed.
  if (plan?.op.startsWith("sinks-") || plan?.fromSink) {
    ctx.io.err(`error: ${classifyPgError(e).reason}`);
    return EXIT.ERROR;
  }
  if (e instanceof InitError) {
    ctx.io.err(`init: ${e.message}`);
    return EXIT.ERROR;
  }
  if (e instanceof ManagedRuntimeError || e instanceof InstallError || e instanceof DaemonControlError) {
    ctx.io.err(`managed-runtime error: ${e.message}`);
    return EXIT.RUNTIME;
  }
  ctx.io.err(`error: ${e instanceof Error ? e.message : String(e)}`);
  return EXIT.ERROR;
}

/**
 * Host-invoked capture writer — fail-open by contract: a telemetry fault must
 * never fail the agent's tool call, so every path (uninstalled home, journal
 * error, bad stdin) exits 0 and prints nothing to stdout. The managed home is
 * never created here.
 */
async function cmdHook(plan: Plan, ctx: CliContext): Promise<number> {
  try {
    // Fail-open means "silently decline capture", never "write through an unsafe
    // root": an absent, symlinked, foreign-owned, loose-mode, or symlinked-
    // component GMAN_HOME captures nothing.
    if (!captureRootSafe(ctx.L)) return EXIT.OK;
    const event = plan.hookEvent ?? "unknown";
    const kind = event.startsWith("otlp") ? (event as any) : "hook";
    const stdin = ctx.io.stdinStream ?? Readable.from([]);
    await runHook(kind, stdin, { journalPath: capturePaths(ctx.L).journal, nodeNs: nodeNamespaceForRoot(ctx.L.root), prefixBytes: HOOK_PREFIX_BYTES, now: () => Date.now() });
  } catch {
    /* swallow — never fail the agent */
  }
  maybeAutostart(ctx); // init installs: bring the recorder back if it isn't running (never waits, never throws)
  return EXIT.OK;
}

/** One deterministic pipeline pass (or a full settle+deliver drain). Capture always runs; delivery may pause. */
async function cmdPipeline(plan: Plan, ctx: CliContext): Promise<number> {
  if (!lstatSafe(ctx.L.root)) {
    ctx.io.err("pipeline: no managed home is installed (run: gman install)");
    return EXIT.RUNTIME;
  }
  if (!captureRootSafe(ctx.L)) {
    ctx.io.err("pipeline: the managed home is unsafe (symlinked, foreign-owned, or loose permissions); refusing");
    return EXIT.RUNTIME;
  }
  const delivery = resolveRecorderDelivery(ctx.L, ctx.env);
  const orch = new Orchestrator({ paths: capturePaths(ctx.L), delivery });
  const res = plan.pipelineMode === "drain" ? await orch.drainAll() : await orch.drainOnce();
  ctx.io.out(`pipeline: finalized ${res.finalized}; delivery: ${describeDelivery(delivery)}`); // secret-free by construction
  return EXIT.OK;
}

// ---- daemon lifecycle ----

/** Live daemon facts for the health channel, read from the running orchestrator. */
function factsSourceFromOrch(ctx: CliContext, orch: Orchestrator): DaemonFactsSource {
  return {
    daemonState: () => {
      const hb = orch.readHeartbeat();
      // No valid fresh heartbeat is never "running": after stop (or with
      // unsafe/corrupt authority) this instance cannot claim liveness.
      if (hb == null) return { state: "degraded" as const, code: "unknown" };
      if (hb.degraded) return { state: "degraded" as const, code: hb.degradedReason };
      return { state: "running" as const };
    },
    journalOk: () => journalWritable(ctx.L, () => captureRootSafe(ctx.L)),
    finality: () => {
      const m = orch.capture.metrics();
      // m.finalized is the cumulative emitted-set total; the channel windows
      // it into an actually time-bounded 24h observation before emission.
      return { open: m.openBuckets, late: m.lateRecords, finalized: { kind: "total" as const, value: m.finalized } };
    },
    queueDepth: () => orch.capture.outbox.counts().pending,
    lastAckMs: () => orch.worker?.snapshot().lastSuccessMs,
    workerPausedReason: () => {
      const s = orch.worker?.snapshot();
      if (s?.paused) return s.pausedReason ?? "unknown";
      // No worker was constructed: the delivery config itself was paused —
      // report that persisted typed reason as the delivery-domain state.
      const ds = orch.deliveryState.read();
      return ds.status === "paused" ? ds.reason : undefined;
    },
    pauseWorker: (reason: string) => orch.worker?.pause(reason),
  };
}

function buildHealthChannel(ctx: CliContext, orch: Orchestrator): HealthChannel {
  return new HealthChannel({ L: ctx.L, env: ctx.env, adapter: ctx.registry.default(), source: factsSourceFromOrch(ctx, orch) });
}

/** The recorder's own coordinate values under the configured external origin. */
function compatKeyFor(ctx: CliContext, origin: string): CompatKey {
  const a = ctx.registry.default();
  return { origin, recorderVersion: RECORDER_VERSION, own: { activity: a.activityContract, envelope: ENVELOPE_VERSION_SPOKEN, health: HEALTH_SCHEMA } };
}

async function cmdStart(plan: Plan, ctx: CliContext): Promise<number> {
  // Preflight before the writer lock: an uninstalled/unsafe home refuses with
  // exit 3 and creates nothing (not even the lock sentinel).
  if (!captureRootSafe(ctx.L)) {
    ctx.io.err("start: the managed home is missing or unsafe; run: gman install");
    return EXIT.RUNTIME;
  }
  if (plan.foreground) {
    // Writer lock only through validation + successful Orchestrator.start(),
    // then released while the foreground process waits for signals.
    let orch;
    try {
      orch = await withWriterLock(ctx.L.lockFile, async () => {
        if (lstatSafe(rotationJournalPath(ctx.L))) await recoverRotation(ctx.L, ctx.cwd ?? process.cwd(), ctx.env);
        return startForegroundUnderLock(ctx.L, ctx.env);
      });
    } catch (e) {
      return mapError(e, ctx);
    }
    const hb = orch.readHeartbeat();
    ctx.io.out(`daemon running in the foreground (pid ${process.pid}) receiver :${hb?.receiverPort}`);
    const channel = buildHealthChannel(ctx, orch);
    void channel.start(); // fail-open: health reporting never blocks the daemon
    return await new Promise<number>((resolve) => {
      const shutdown = async () => {
        await channel.postFinal("stopping"); // best-effort final assertion (§4.6)
        await orch.stop();
        resolve(EXIT.OK);
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    });
  }
  const res = await withWriterLock(ctx.L.lockFile, async () => {
    if (lstatSafe(rotationJournalPath(ctx.L))) await recoverRotation(ctx.L, ctx.cwd ?? process.cwd(), ctx.env);
    return startDetachedUnderLock(ctx.L, ctx.env);
  });
  if (!res.ok) {
    ctx.io.err(`start failed: ${res.error}`);
    return EXIT.RUNTIME;
  }
  ctx.io.out(res.alreadyRunning ? `daemon already running (pid ${res.pid}) receiver :${res.receiverPort}` : `daemon started (pid ${res.pid}) receiver :${res.receiverPort}`);
  return EXIT.OK;
}

async function cmdStop(ctx: CliContext): Promise<number> {
  // Absent home: clean no-op that creates nothing (not even the lock sentinel).
  if (!lstatSafe(ctx.L.root)) {
    ctx.io.out("daemon not running");
    return EXIT.OK;
  }
  // The full trusted root is validated before any lock is acquired or any
  // authority file is read — a symlinked/foreign/loose GMAN_HOME must never
  // receive a .writer-lock (or anything else) through the unsafe path.
  if (!captureRootSafe(ctx.L)) {
    ctx.io.err("stop: the managed home is unsafe (symlinked, foreign-owned, or loose permissions); refusing");
    return EXIT.RUNTIME;
  }
  // stop mutates daemon state (pidfile/lock cleanup, signalling) — serialize it
  // under the writer lock so it can never race a restart/rotation/install.
  const r = await withWriterLock(ctx.L.lockFile, () => stopDaemonCmd(ctx.L));
  if (r.ok || r.reason === "no_pidfile" || r.reason === "not_running_cleaned") {
    ctx.io.out(r.ok ? "daemon stopped (signalled)" : "daemon not running");
    return EXIT.OK;
  }
  ctx.io.err(`stop refused: ${r.reason}`);
  return EXIT.ERROR;
}

async function cmdRestart(ctx: CliContext): Promise<number> {
  if (!captureRootSafe(ctx.L)) {
    ctx.io.err("restart: the managed home is missing or unsafe; run: gman install");
    return EXIT.RUNTIME;
  }
  // stop → bounded wait → the same proven-activation start, in one writer-lock hold.
  const res = await withWriterLock(ctx.L.lockFile, async () => {
    const r = stopDaemonCmd(ctx.L);
    if (!r.ok && r.reason !== "no_pidfile" && r.reason !== "not_running_cleaned") return { ok: false as const, error: `stop refused: ${r.reason}` };
    if (!(await waitForExit(ctx.L))) return { ok: false as const, error: "daemon did not exit" };
    if (lstatSafe(rotationJournalPath(ctx.L))) await recoverRotation(ctx.L, ctx.cwd ?? process.cwd(), ctx.env);
    return startDetachedUnderLock(ctx.L, ctx.env);
  });
  if (!res.ok) {
    ctx.io.err(`restart failed: ${res.error}`);
    return EXIT.RUNTIME;
  }
  ctx.io.out(`daemon restarted (pid ${res.pid}) receiver :${res.receiverPort}`);
  return EXIT.OK;
}

/** Hidden `__daemon <nonce>` child: never touches the writer lock; refuses without a valid single-use startup record. */
async function cmdDaemonChild(plan: Plan, ctx: CliContext): Promise<number> {
  let orch;
  try {
    orch = await runDaemonChild(ctx.L, plan.daemonNonce!, ctx.env);
  } catch (e) {
    ctx.io.err(`daemon refused: ${e instanceof Error ? e.message : e}`);
    return EXIT.ERROR;
  }
  const channel = buildHealthChannel(ctx, orch);
  void channel.start(); // fail-open: health reporting never blocks the daemon
  const idleMarker = path.join(ctx.L.stateDir, "idle-exit");
  try {
    fs.rmSync(idleMarker, { force: true });
  } catch {
    /* best-effort */
  }
  return await new Promise<number>((resolve) => {
    let done = false;
    const shutdown = async () => {
      if (done) return;
      done = true;
      await channel.postFinal("stopping"); // best-effort final assertion (§4.6)
      await orch.stop();
      resolve(EXIT.OK);
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    // init installs stop themselves when idle; the next hook starts them again.
    idleWatch(ctx, () => orch.capture.outbox.counts().pending, () => {
      try {
        fs.writeFileSync(idleMarker, String(Date.now()), { mode: 0o600 });
      } catch {
        /* best-effort */
      }
      void shutdown();
    });
  });
}

async function cmdRotate(plan: Plan, ctx: CliContext): Promise<number> {
  if (!captureRootSafe(ctx.L)) {
    ctx.io.err("rotate-secret: the managed home is missing or unsafe; run: gman install");
    return EXIT.RUNTIME;
  }
  if (readManifest(ctx.L.manifestPath)?.init) {
    ctx.io.err("rotate-secret: not available for installs made by `gman init` yet; re-run `gman init` after `gman uninstall` to get a new secret");
    return EXIT.RUNTIME;
  }
  const cwd = ctx.cwd ?? process.cwd();
  if (plan.rotateMode === "status") {
    ctx.io.out(`rotation: ${rotationPhase(ctx.L, cwd)}`);
    return EXIT.OK;
  }
  if (plan.rotateMode === "finalize") {
    const r = await withWriterLock(ctx.L.lockFile, () => rotateFinalize(ctx.L, cwd, ctx.env));
    ctx.io.out(`rotation finalized: sole accepted slot ${r.newSlotFingerprint.slice(0, "sha256:".length + 12)} (old secret revoked, verified live)`);
    return EXIT.OK;
  }
  const r = await withWriterLock(ctx.L.lockFile, () => rotateStage(ctx.L, cwd, ctx.env));
  ctx.io.out(`rotation staged: old+new accepted${r.daemonWasRunning ? " (verified live)" : " (daemon stopped; both slots load at next start)"}; header on new ${r.newSlotFingerprint.slice(0, "sha256:".length + 12)}`);
  ctx.io.out("finalize after the daemon observes REAL traffic with the new secret: gman rotate-secret --finalize");
  return EXIT.OK;
}

async function cmdInstall(plan: Plan, ctx: CliContext): Promise<number> {
  if (!ctx.selfArtifact) return usageErr(ctx, "install: no distribution artifact available in this invocation");
  const r = await installRecorder({
    L: ctx.L,
    adapter: ctx.registry.default(),
    cwd: ctx.cwd ?? process.cwd(),
    artifactPath: ctx.selfArtifact,
    version: RECORDER_VERSION,
    ...(plan.newPort ? { newPort: true } : {}),
    ...(ctx.__selfTest ? { selfTest: ctx.__selfTest } : {}),
  });
  if (r.recovered.runtime !== "idle") ctx.io.out(`recovered interrupted runtime install: ${r.recovered.runtime}`);
  if (r.recovered.settings !== "idle") ctx.io.out(`recovered interrupted settings install: ${r.recovered.settings}`);
  ctx.io.out(`installed ${RECORDER_VERSION} -> ${r.launcher}${r.reusedRuntime ? " (runtime reused, verified)" : ""}`);
  ctx.io.out(`settings:  ${r.settings.settingsLocalPath} (local secret placed)`);
  ctx.io.out(`hooks:     ${r.settings.hooksAdded} added in ${r.settings.hookSettingsPath}`);
  if (r.settings.excludeAdded) ctx.io.out("exclude:   local settings excluded from Git");
  ctx.io.out("capture:   not running (start it with: gman start)");
  return EXIT.OK;
}

async function cmdUninstall(plan: Plan, ctx: CliContext): Promise<number> {
  if (lstatSafe(ctx.L.root) && captureRootSafe(ctx.L)) {
    let m = null;
    try {
      m = readManifest(ctx.L.manifestPath);
    } catch {
      /* the legacy path reports a broken manifest */
    }
    if (m?.init) return cmdInitUninstall(plan, ctx);
  }
  if (plan.all) return usageErr(ctx, "--all applies to installs made by `gman init`");
  const r = await uninstallRecorder({ L: ctx.L, adapter: ctx.registry.default(), cwd: ctx.cwd ?? process.cwd(), purge: !!plan.purge, env: ctx.env });
  if (!r.installed) {
    ctx.io.out("nothing installed");
    return EXIT.OK;
  }
  if (r.settings) {
    ctx.io.out(`settings:  header ${r.settings.headerRemoved ? "removed" : "preserved (changed since install)"}; hooks ${r.settings.hooksPreserved ? "preserved (changed since install)" : `removed (${r.settings.hooksRemoved})`}`);
    if (r.settings.excludeRemoved || r.settings.excludePreserved) ctx.io.out(`exclude:   ${r.settings.excludeRemoved ? "entry removed" : "preserved (changed since install)"}`);
  }
  ctx.io.out(`removed:   ${r.runtime!.removed.length} managed path(s)`);
  if (r.runtime!.purged.length) ctx.io.out(`purged:    ${r.runtime!.purged.length} evidence path(s)`);
  else if (r.runtime!.preservedEvidence.length) ctx.io.out(`evidence:  ${r.runtime!.preservedEvidence.length} path(s) preserved (use --purge to remove)`);
  return EXIT.OK;
}

function cmdVersion(plan: Plan, ctx: CliContext): number {
  const rep = versionReport(ctx.registry, ctx.L);
  if (plan.json) ctx.io.out(JSON.stringify(rep));
  else {
    ctx.io.out(`recorder   ${rep.recorder}`);
    ctx.io.out(`adapter    ${rep.adapter}`);
    ctx.io.out(`activity   ${rep.activity_contract}`);
    ctx.io.out(`gateway    ${rep.gateway_compat}`);
  }
  return EXIT.OK;
}

async function cmdAuthLogin(plan: Plan, ctx: CliContext): Promise<number> {
  let key: string;
  if (plan.stdinMode === "required") {
    if (ctx.io.isStdinTTY) return usageErr(ctx, "--stdin requires piped input, not an interactive terminal");
    if (ctx.io.stdin == null) return usageErr(ctx, "no stdin provided for --stdin enrollment");
    key = enrollFromStdin(ctx.io.stdin, { isTTY: !!ctx.io.isStdinTTY }); // real tty fact, not hardcoded
  } else {
    // "prompt": a hidden-TTY prompt is available only on a real TTY (set by the entrypoint).
    if (!ctx.io.promptSecret) return usageErr(ctx, "interactive login requires a TTY; use --stdin for non-interactive enrollment");
    key = await ctx.io.promptSecret("API key (hidden): ");
  }
  const r = login(ctx.L, key);
  ctx.io.out(`enrolled credential (${r.fingerprint.slice(0, "sha256:".length + 12)})`); // fingerprint, not the key
  return EXIT.OK;
}

function cmdAuthLogout(ctx: CliContext): number {
  const r = logout(ctx.L);
  ctx.io.out(r.removed ? "credential removed" : "no credential enrolled");
  return EXIT.OK;
}

function cmdAuthStatus(ctx: CliContext): number {
  const s = authStatus(ctx.L, ctx.env);
  if (s.valid) ctx.io.out(`credential: ${s.source} ${s.masked}`);
  else if (s.source === "none") ctx.io.out("credential: none enrolled");
  else ctx.io.out(`credential: ${s.source} (invalid${s.error ? ": " + s.error : ""})`);
  return EXIT.OK;
}

function cmdForwarding(plan: Plan, ctx: CliContext): number {
  if (plan.op === "forwarding-set") setForwarding(ctx.L, !!plan.forwardingEnable);
  const r = resolveForwarding(ctx.L, ctx.env);
  ctx.io.out(`cloud forwarding: ${r.enabled ? "enabled" : "disabled"} (source: ${r.source})`);
  return EXIT.OK;
}

/**
 * Managed-runtime installation integrity — distinct from capture health. A
 * committed runtime requires both a valid launcher and a revalidated recorded
 * interpreter:
 *  - "absent"    → no `current` pointer at all;
 *  - "installed" → valid launcher and valid recorded interpreter;
 *  - "corrupt"   → `current` present but invalid, OR launcher/interpreter missing
 *                  or unrevalidatable (present-but-incomplete).
 */
function installationState(L: GmanLayout): "absent" | "installed" | "corrupt" {
  if (!lstatSafe(L.currentLink)) return "absent";
  try {
    currentTarget(L);
    currentLauncher(L);
    revalidateInterpreter(L.runtimePath); // committed runtime needs a valid interpreter authority
    return "installed";
  } catch {
    return "corrupt";
  }
}

function captureState(L: GmanLayout): CaptureState {
  const inst = installationState(L);
  if (inst === "corrupt") return "corrupt";
  // Evidence-driven: a fresh, listening, non-degraded daemon heartbeat proves
  // running/listening (not "capture succeeded"); anything less is not running
  // or unknown. Liveness alone is never overclaimed.
  const d = daemonState(L);
  if (d.state === "running") return "running";
  if (d.state === "degraded" || d.state === "authority_unsafe") return "unknown";
  return "not_running";
}

function captureLabel(L: GmanLayout, s: CaptureState): string {
  if (s === "corrupt") return "CORRUPT (managed state present but invalid)";
  const d = daemonState(L);
  switch (d.state) {
    case "running":
      return `running (receiver listening :${d.receiverPort})`;
    case "degraded":
      return `degraded (${d.reason})`;
    case "authority_unsafe":
      return `authority unsafe (${d.error})`;
    default:
      return "not running";
  }
}

/**
 * OTLP configuration + proof line. "proven (current daemon)" requires an
 * ingested observation bound to the current heartbeat token and current port and
 * a currently-accepted slot fingerprint; a stale observation is "previously
 * observed"; none → "unproven". Auth-only probes never advance this.
 */
function otlpLine(L: GmanLayout): string | null {
  let port: number | null;
  try {
    port = readReceiverPort(L);
  } catch (e) {
    return `configured but receiver.json is unsafe (${e instanceof Error ? e.message : e})`;
  }
  if (port == null) return null;
  const t = readTraffic(L);
  const d = daemonState(L);
  let proof = "unproven";
  if (t.watermark > 0) {
    proof = "previously observed";
    if (d.state === "running" && t.daemon_token === d.token && t.receiver_port === d.receiverPort) {
      try {
        const accepted = new Set(readAcceptedSecrets(L).map(fpValue));
        if (Object.keys(t.by_fp).some((fp) => accepted.has(fp))) proof = "proven (current daemon)";
      } catch {
        /* no slot store → stays previously observed */
      }
    }
  }
  return `configured (loopback :${port}) — ${proof}`;
}

function rotationLine(L: GmanLayout): string {
  const raw = lstatSafe(rotationJournalPath(L));
  if (!raw) return "idle";
  try {
    const o = JSON.parse(fs.readFileSync(rotationJournalPath(L), "utf8"));
    return typeof o?.phase === "string" ? o.phase : "in progress";
  } catch {
    return "journal unreadable (recovery required)";
  }
}

/**
 * T2-S5: the local -> cloud session mapping, read-only.
 *
 * The hooks capture layer mints one stable GMAN UUID per Claude Code session
 * and persists it to <GMAN_HOME>/state/sessions.json. Activation correlation
 * needs exactly that UUID: the operator must be able to name the session they
 * just ran, and nothing else can supply it.
 *
 * Deterministic by construction: entries are emitted in the file's own key
 * order reversed (most recently minted first is not knowable from a flat map,
 * so the order is the map's insertion order as persisted), and the shape is
 * fixed. It reports only what the mapping file actually establishes — a local
 * session id was seen and given a UUID. It does not claim the session was
 * captured, delivered, or is visible in the cockpit.
 */
/**
 * Whether sessions can reach the cockpit at all. With the local-only target (the `init`
 * default) and no gateway sink added, nothing is uploaded, so a cockpit link would be dead.
 */
function cockpitReachable(ctx: CliContext): boolean {
  try {
    if (readDeliveryTarget(ctx.L).kind !== "local") return true;
  } catch {
    return true; // an unreadable target is reported elsewhere; don't hide links on a guess
  }
  try {
    return readSinksConfig(ctx.L)?.sinks.some((x) => x.type === "gateway") ?? false;
  } catch {
    return false;
  }
}

function readSessionMappings(ctx: CliContext): { claude_session_id: string; gman_session_id: string; cockpit_url: string | null }[] {
  const base = (ctx.env.GMAN_DASHBOARD_URL || "https://getmyagentnow.com").replace(/\/+$/, "");
  const reachable = cockpitReachable(ctx);
  try {
    const raw = fs.readFileSync(capturePaths(ctx.L).sessionMap, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    const out: { claude_session_id: string; gman_session_id: string; cockpit_url: string | null }[] = [];
    for (const [claude, gman] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof claude !== "string" || typeof gman !== "string" || gman.length === 0) continue;
      out.push({ claude_session_id: claude, gman_session_id: gman, cockpit_url: reachable ? `${base}/cockpit/dev/sessions/${gman}` : null });
    }
    return out;
  } catch {
    return []; // absent or unreadable mapping is "none known", never an error
  }
}

function cmdStatus(plan: Plan, ctx: CliContext): number {
  const cap = captureState(ctx.L);
  const target = readDeliveryTarget(ctx.L);
  const forwarding = resolveForwarding(ctx.L, ctx.env);
  const cred = resolveCredential(ctx.L, ctx.env);
  const st = assembleDeliveryStatus({ captureState: cap, target, forwardingEnabled: forwarding.enabled, credential: { present: cred.present, valid: cred.valid } });
  if (plan.json) {
    // The recorder's local view of the health domains — identity state
    // and per-coordinate compat verdicts (evidence-only, unknown when never
    // checked). Never an end-to-end pipeline-health claim.
    const idR = readInstallationId(ctx.L);
    let compat: Record<string, { verdict: string; code?: string }> | null = null;
    if (target.kind === "external") {
      const key = compatKeyFor(ctx, target.id);
      const now = Date.now();
      compat = {};
      for (const c of ["activity", "envelope", "health"] as Coordinate[]) {
        const v = readVerdict(ctx.L, key, c, now);
        compat[c] = { verdict: v.verdict, ...(v.code ? { code: v.code } : {}) };
      }
    }
    const sessions = readSessionMappings(ctx);
    ctx.io.out(JSON.stringify({ ...st, health: { installation: idR.state, compat }, sessions }));
  } else {
    ctx.io.out(`capture:  ${captureLabel(ctx.L, cap)}`);
    const d = st.delivery;
    const tid = d.target.kind === "external" ? d.target.id : d.target.kind === "local" ? "local sessions" : "loopback";
    ctx.io.out(`delivery: ${d.state}${d.reason ? " (" + d.reason + ")" : ""} -> ${tid}${d.outboxRetained ? " [outbox retained]" : ""}`);
    const otlp = otlpLine(ctx.L);
    if (otlp) ctx.io.out(`otlp:     ${otlp}`);
    const sessions = readSessionMappings(ctx);
    if (sessions.length > 0) {
      const last = sessions[sessions.length - 1];
      ctx.io.out(`session:  ${last.gman_session_id}`);
      if (last.cockpit_url) ctx.io.out(`cockpit:  ${last.cockpit_url}`);
      else ctx.io.out(`view:     ${invocation(ctx.env)} open (sessions stay on this machine)`);
    }
  }
  return cap === "corrupt" ? EXIT.RUNTIME : EXIT.OK; // corruption is a managed-runtime error
}

/** Per-coordinate compat lines from the durable verdict cache (evidence-only). */
function compatLines(ctx: CliContext): string[] {
  let target;
  try {
    target = readDeliveryTarget(ctx.L);
  } catch {
    return ["  compat:     target config unsafe"];
  }
  if (target.kind !== "external") return ["  compat:     local-only target (no gateway coordinates)"];
  const key = compatKeyFor(ctx, target.id);
  const now = Date.now();
  return (["activity", "envelope", "health"] as Coordinate[]).map((c) => {
    const v = readVerdict(ctx.L, key, c, now);
    const age = v.checkedAgeMs == null ? "never checked" : `checked ${Math.round(v.checkedAgeMs / 1000)}s ago`;
    return `  compat:     ${c} ${key.own[c]} -> ${v.verdict}${v.code ? ` (${v.code})` : ""} [${age}]`;
  });
}

/** A gateway that has said it can't accept what this recorder sends is a failure, from the verdict cache. */
function compatProblems(ctx: CliContext, inv: string): Check[] {
  let target;
  try {
    target = readDeliveryTarget(ctx.L);
  } catch {
    return []; // reported by the plain checks
  }
  if (target.kind !== "external") return [];
  const key = compatKeyFor(ctx, target.id);
  const now = Date.now();
  return (["activity", "envelope", "health"] as Coordinate[]).flatMap((c): Check[] => {
    const v = readVerdict(ctx.L, key, c, now);
    if (v.verdict !== "incompatible") return [];
    return [{ status: "fail", label: `compat ${c}`, name: "gateway", detail: `${target.id} doesn't accept this recorder's ${c} format ${key.own[c]}${v.code ? ` (${v.code})` : ""}`, fix: `update the recorder: npx -y @gman-ai/recorder@latest init` }];
  });
}

function identityLine(ctx: CliContext): string {
  const r = readInstallationId(ctx.L);
  if (r.state === "valid") return `  identity:   ${r.installationId}`;
  if (r.state === "absent") return "  identity:   absent (minted at install)";
  return `  identity:   UNSAFE (${r.error})`;
}

async function cmdDoctor(plan: Plan, ctx: CliContext): Promise<number> {
  // Installs made by `gman init` get plain checks; the state lines below become
  // the --verbose details. Older installs keep the full listing.
  let hasInit = false;
  try {
    hasInit = !!readManifest(ctx.L.manifestPath)?.init;
  } catch {
    /* reported below as install state */
  }
  const plain = hasInit && installationState(ctx.L) !== "corrupt";
  const details: string[] = [];
  // Problems in the state below that the plain checks don't cover; in plain mode
  // each becomes a check with its fix and counts toward the exit code.
  const problems: Check[] = [];
  const inv = invocation(ctx.env);
  const unsafeFix = `check ownership and permissions under ${ctx.L.root} (owner-only, your user)`;
  const io = { out: plain ? (l: string) => void details.push(l) : (l: string) => ctx.io.out(l) };
  if (!plain) io.out("gman doctor");
  const a = ctx.registry.default();
  io.out(`  adapter:    ${a.id}/${a.observedVersion} (${a.activityContract}, iface v${a.interfaceVersion})`);
  try {
    const rec = revalidateInterpreter(ctx.L.runtimePath);
    io.out(`  node:       ${rec.node_version} (${rec.node_path})`);
  } catch (e) {
    io.out(`  node:       unavailable (${e instanceof Error ? e.message : e})`);
    problems.push({ status: "fail", label: "node runtime", detail: `the recorder can't use its recorded Node: ${e instanceof Error ? e.message : e}`, fix: `${inv} init (records the Node you run it with)` });
  }
  const inst = installationState(ctx.L);
  io.out(`  install:    ${inst}`);
  if (inst === "installed") io.out(`  launcher:   ${currentLauncher(ctx.L)}`);
  else if (inst === "corrupt") io.out("  launcher:   CORRUPT — managed state is present but invalid/incomplete");
  else io.out("  launcher:   not installed");
  const cred = resolveCredential(ctx.L, ctx.env);
  io.out(`  credential: ${cred.source}${cred.valid ? " (valid)" : cred.present ? " (invalid)" : ""}`);
  let forwardingEnabled = false;
  try {
    const fwd = resolveForwarding(ctx.L, ctx.env);
    forwardingEnabled = fwd.enabled;
    io.out(`  forwarding: ${fwd.enabled ? "on" : "off"} (${fwd.source})`);
  } catch (e) {
    io.out(`  forwarding: error (${e instanceof Error ? e.message : e})`);
    problems.push({ status: "fail", label: "forwarding", name: "cloud consent", detail: `the consent setting can't be read: ${e instanceof Error ? e.message : e}`, fix: unsafeFix });
  }
  let deliveryTarget: TargetConfig | null = null;
  try {
    deliveryTarget = readDeliveryTarget(ctx.L);
  } catch (e) {
    // The plain checks report an unreadable target, with its fix.
    io.out(`  delivery:   error (${e instanceof Error ? e.message : e})`);
  }
  if (deliveryTarget) {
    try {
      const st = assembleDeliveryStatus({ captureState: captureState(ctx.L), target: deliveryTarget, forwardingEnabled, credential: { present: cred.present, valid: cred.valid } });
      io.out(`  capture:    ${captureLabel(ctx.L, st.capture.state)}`);
      io.out(`  delivery:   ${st.delivery.state}${st.delivery.reason ? " (" + st.delivery.reason + ")" : ""}`);
    } catch (e) {
      io.out(`  delivery:   error (${e instanceof Error ? e.message : e})`);
      problems.push({ status: "fail", label: "delivery state", detail: `can't be read: ${e instanceof Error ? e.message : e}`, fix: unsafeFix });
    }
  }
  const otlp = otlpLine(ctx.L);
  io.out(`  otlp:       ${otlp ?? "not configured"}`);
  io.out(`  rotation:   ${rotationLine(ctx.L)}`);
  io.out(identityLine(ctx));
  const id = readInstallationId(ctx.L);
  if (id.state !== "valid" && id.state !== "absent") problems.push({ status: "fail", label: "identity", name: "installation id", detail: `can't be read safely: ${id.error}`, fix: unsafeFix });
  // --probe: live per-coordinate negotiation against the configured external
  // gateway; verdicts are recorded as evidence. Without it, the cached
  // verdicts (with their age) are shown.
  if (plan.probe) {
    let target;
    try {
      target = readDeliveryTarget(ctx.L);
    } catch (e) {
      io.out(`  probe:      target config unsafe (${e instanceof Error ? e.message : e})`);
      if (!plain) return inst === "corrupt" ? EXIT.RUNTIME : EXIT.OK;
    }
    if (target && target.kind !== "external") {
      io.out("  probe:      skipped (local-only target)");
    } else if (target) {
      const d = resolveRecorderDelivery(ctx.L, ctx.env);
      if (d.status !== "ready" || !d.target.apiKey) {
        io.out(`  probe:      skipped (delivery ${d.status === "paused" ? d.reason : "not ready"})`);
      } else {
        const key = compatKeyFor(ctx, target.id);
        const out = await probeGateway(target.id, d.target.apiKey, key.own);
        if (!out.ok) {
          // 401/403 here is credential evidence — reported as such; the
          // daemon's own channels pause on their next authenticated exchange.
          io.out(out.kind === "credential_rejected" ? `  probe:      credential rejected (${out.status})` : `  probe:      unreachable (${out.error})`);
          problems.push(
            out.kind === "credential_rejected"
              ? { status: "fail", label: "probe", name: "cloud key", detail: `${target.id} rejected the API key (${out.status})`, fix: `${inv} auth login (create a key at https://getmyagentnow.com/cockpit/dev/keys), then ${inv} delivery resume` }
              : { status: "warn", label: "probe", name: "gateway", detail: `${target.id} can't be reached: ${out.error}`, fix: `check the network or proxy, then ${inv} doctor --probe` },
          );
        } else {
          recordVerdicts(ctx.L, key, out.verdicts, Date.now());
          for (const c of ["activity", "envelope", "health"] as Coordinate[]) {
            const v = out.verdicts[c];
            io.out(`  probe:      ${c} ${key.own[c]} -> ${v.verdict}${v.code ? ` (${v.code})` : ""}`);
          }
        }
      }
    }
  }
  for (const line of compatLines(ctx)) io.out(line);
  problems.push(...compatProblems(ctx, inv));
  if (inst === "corrupt") return EXIT.RUNTIME;
  // Installs made by `gman init`: end-to-end checks, each with its fix.
  if (plain) return cmdInitDoctor(ctx, { verbose: !!plan.verbose || !!plan.probe, details, problems });
  return EXIT.OK;
}

function usageErr(ctx: CliContext, msg: string): number {
  ctx.io.err(msg);
  return EXIT.USAGE;
}

function printHelp(io: CliIO): void {
  for (const line of [
    "usage: gman <command>",
    "",
    "  init [--user] [--no-otel] [--cloud]          set up capture for Claude Code in this project",
    "  last [--md | --json]                         what the latest session did: failures, changes, cost",
    "  open [<session>] [--from <sink>] [--json]    view a recorded session in the browser",
    "  status [--json]                              what's being captured and where it goes",
    "  doctor [--verbose] [--probe]                 check everything; prints a fix for each problem",
    "  uninstall [--all] [--purge]                  remove capture from this project (--all: everywhere)",
    "",
    "  sinks list | add <type> <name> | remove | test | migrate | sql   where records go (files, cloud, your Postgres)",
    "  delivery target <url|local> | resume | status                   the delivery target, and un-pausing it",
    "  auth login [--stdin] | logout | status                          the GMAN cloud API key",
    "  start [--foreground] | stop | restart                           the background recorder",
    "  version [--json]                                                versions of the recorder and its formats",
    "",
    "Less common: forwarding <enable|disable|status>, rotate-secret [--finalize|--status], pipeline [--once|--drain],",
    "install (the older per-project setup; use init), hook <event> (run by Claude Code's hooks).",
  ])
    io.out(line);
}
