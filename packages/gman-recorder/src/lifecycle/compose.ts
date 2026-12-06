// `gman install` / `gman uninstall` composition. Sequences
// the two approved transactions (managed-runtime install, settings/secret
// placement) with recovery convergence first, a self-staged artifact, and a
// generated high-entropy loopback secret that is never printed, logged, or
// returned to the caller. Install is compensated: if the settings phase fails on
// a fresh runtime install, the runtime is uninstalled again (captured evidence is
// never touched); a pre-existing runtime is left in place. Uninstall runs the
// fingerprint-gated settings removal first (it needs the manifest + launcher that
// the runtime uninstall would delete), then removes the owned runtime boundary.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { withWriterLock } from "../runtime/lock.ts";
import { ensureLayout } from "../runtime/paths.ts";
import { computeDirChecksum } from "./promote.ts";
import { installManagedRuntimeUnderLock, uninstallManagedRuntimeUnderLock, recoverInstallUnderLock, InstallError, type UninstallResult } from "./managed-runtime.ts";
import { installSettings, uninstallSettings, recoverSettingsInstall, SettingsRolledBackError, SettingsPreflightError, type SettingsInstallResult, type SettingsUninstallResult } from "./settings-install.ts";
import { allocateReceiverPort, classifyRecordedPort } from "../runtime/receiver-config.ts";
import { daemonState, daemonHoldsPort, stopDaemonCmd, waitForExit } from "../daemon/control.ts";
import { rotationJournalPath, readSlotStoreState } from "../settings/rotation-adapters.ts";
import { readManifest } from "../runtime/manifest.ts";
import { ensureInstallationIdentity } from "../health/identity.ts";
import { lstatSafe } from "../runtime/secure-io.ts";
import type { GmanLayout } from "../runtime/paths.ts";
import type { AgentAdapter } from "../adapter/registry.ts";

export interface InstallRecorderInput {
  L: GmanLayout;
  adapter: AgentAdapter;
  cwd: string;
  /** The distribution artifact to install — the running bundle itself. */
  artifactPath: string;
  version: string;
  /** Typed port-repair operation: stop the daemon identity-safely, allocate fresh, rewrite port+endpoint+ownership in the one transaction. */
  newPort?: boolean;
  /** Isolated, non-mutating self-test; defaults to executing the staged launcher's `version --json`. */
  selfTest?: (dir: string) => void;
  /** Test seam: forwarded to installSettings.__beforeApply (simulate plan→apply races). */
  __beforeApplySettings?: (key: string) => void;
  /** Test seam: force the settings terminal fsync to fail (durability-unknown path). */
  __failTerminalFsyncSettings?: boolean;
}
export interface InstallRecorderResult {
  launcher: string;
  versionDir: string;
  reusedRuntime: boolean;
  recovered: { runtime: string; settings: string };
  settings: SettingsInstallResult;
}

/** Copy the running artifact into a fresh staging dir (bin/gman, 0755). */
export function stageSelf(L: GmanLayout, artifactPath: string): string {
  const st = lstatSafe(artifactPath);
  if (!st || !st.isFile()) throw new InstallError(`distribution artifact is not a regular file: ${artifactPath}`);
  const dir = path.join(L.stagingDir, `stage-${randomBytes(6).toString("hex")}`);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, "bin", "gman"), fs.readFileSync(artifactPath), { mode: 0o755 });
  return dir;
}

/** Default self-test: run the staged launcher's `version --json` with an isolated, throwaway GMAN_HOME. */
export function defaultSelfTest(version: string): (dir: string) => void {
  return (dir) => {
    const isolatedHome = path.join(dir, ".selftest-home");
    let out: string;
    try {
      out = execFileSync(process.execPath, [path.join(dir, "bin", "gman"), "version", "--json"], {
        encoding: "utf8",
        timeout: 15_000,
        env: { PATH: process.env.PATH ?? "", GMAN_HOME: isolatedHome },
      });
    } catch (e: any) {
      throw new Error(`staged launcher failed to execute: ${e?.message ?? e}`);
    }
    let rep: any;
    try {
      rep = JSON.parse(out);
    } catch {
      throw new Error("staged launcher did not produce valid version JSON");
    }
    if (rep?.recorder !== version) throw new Error(`staged launcher reports version '${rep?.recorder}', expected '${version}'`);
    if (lstatSafe(isolatedHome)) throw new Error("staged self-test created state (a read-only command must not)");
  };
}

export async function installRecorder(input: InstallRecorderInput): Promise<InstallRecorderResult> {
  const { L, adapter, cwd, artifactPath, version } = input;
  ensureLayout(L.root);

  // One writer authority across the complete composed operation: recovery of both
  // transactions, the runtime install, the settings install, and any compensation.
  // No concurrent lifecycle command can observe or roll back a live journal that
  // this process is still using.
  return withWriterLock(L.lockFile, async () => {
    // (1) Converge any prior interrupted transactions from durable evidence.
    const recoveredRuntime = recoverInstallUnderLock(L);
    const recoveredSettings = recoverSettingsInstall(L, cwd); // idle short-circuits without a repo
    if (lstatSafe(rotationJournalPath(L))) {
      throw new InstallError("a secret rotation is in progress (rotation journal present); finalize or recover it before (re)installing");
    }

    // (1b) all non-mutating authority checks first. Nothing below may stop the
    // daemon, allocate a port, or touch the runtime until every authority the
    // install depends on has validated — a repair command must never take a
    // healthy recorder down only to refuse afterwards.
    //
    // Enrollment/secret authority: Reinstall preserves the enrolled secret
    // (a coordinated change is exclusively `gman rotate-secret`'s job).
    // Fail-closed rule: fresh generation only when the enrollment
    // (manifest.settings) and the slot store are both provably absent; any other
    // combination is authority drift, never a first install.
    const enrolled = !!readManifest(L.manifestPath)?.settings;
    const slots = readSlotStoreState(L);
    let secret: string;
    if (enrolled && slots.state === "present") {
      secret = slots.secrets[0]; // reinstall: reuse, never rotate
    } else if (!enrolled && slots.state === "absent") {
      secret = randomBytes(32).toString("base64url"); // provably first install
    } else {
      throw new InstallError(
        `enrollment/secret authority is inconsistent (enrolled=${enrolled}, slot store=${slots.state}${slots.state === "unsafe_or_corrupt" ? `: ${slots.error}` : ""}); ` +
          "refusing to (re)install over drifted authority — review the state, or uninstall first"
      );
    }
    // Daemon authority (non-mutating): unsafe authority refuses before any stop.
    const daemonPre = daemonState(L);
    if (daemonPre.state === "authority_unsafe") {
      throw new InstallError(`daemon authority is unsafe (${daemonPre.error}); manual review required before (re)installing`);
    }
    // Port authority (non-mutating): the recorded port file must be readable and
    // classifiable before --new-port is allowed to stop anything.
    let portDecision: Awaited<ReturnType<typeof classifyRecordedPort>> | null = null;
    if (!input.newPort) {
      portDecision = await classifyRecordedPort(L, (p) => daemonHoldsPort(L, p)); // throws (typed, fail-closed) on unsafe/corrupt receiver.json
      if (portDecision.action === "refuse") {
        throw new InstallError(`recorded receiver port ${portDecision.port} is occupied by another process; repair with: gman install --new-port`);
      }
    }

    // (1c) mutations begin only now — every authority above has validated.
    // Installation identity: idempotent — a valid existing id+seq
    // pair is kept exactly (reinstall = same identity, seq continuity);
    // half-present or unsafe authority refused above the mint, fail-closed.
    ensureInstallationIdentity(L);
    let endpointPort: number;
    if (input.newPort) {
      if (daemonPre.state === "running" || daemonPre.state === "degraded") {
        const stop = stopDaemonCmd(L);
        if (!stop.ok && stop.reason !== "not_running_cleaned" && stop.reason !== "no_pidfile") throw new InstallError(`--new-port could not stop the running daemon (${stop.reason})`);
        if (!(await waitForExit(L))) throw new InstallError("--new-port: the daemon did not exit");
      }
      endpointPort = await allocateReceiverPort();
    } else {
      endpointPort = portDecision!.port;
    }

    // (2) Whether a committed runtime existed before this attempt (compensation boundary).
    const hadRuntime = lstatSafe(L.currentLink) != null;

    // (3) Stage the running artifact and run the managed-runtime transaction.
    const stagedDir = stageSelf(L, artifactPath);
    let runtime;
    try {
      runtime = installManagedRuntimeUnderLock({
        L,
        version,
        stagedDir,
        expectedChecksum: computeDirChecksum(stagedDir),
        selfTest: input.selfTest ?? defaultSelfTest(version),
      });
    } finally {
      if (lstatSafe(stagedDir)) fs.rmSync(stagedDir, { recursive: true, force: true }); // reuse path leaves the staged copy
    }

    // (4) Settings + secret placement. The secret is generated here, handed only
    //     to the settings transaction, and dropped — never printed or returned.
    //     A failure on a fresh runtime compensates by uninstalling it (captured
    //     evidence is preserved); a pre-existing runtime stays.
    try {
      // The secret was decided fail-closed in (1c) — reused for an enrolled
      // reinstall, freshly generated only for a provably first install.
      const settings = installSettings({ L, adapter, cwd, secret, endpointPort, ...(input.__beforeApplySettings ? { __beforeApply: input.__beforeApplySettings } : {}), ...(input.__failTerminalFsyncSettings ? { __failTerminalFsync: true } : {}) });
      return { launcher: runtime.launcher, versionDir: runtime.versionDir, reusedRuntime: runtime.reused, recovered: { runtime: recoveredRuntime, settings: recoveredSettings }, settings };
    } catch (e) {
      // Compensate only on an explicit typed outcome: the transaction rolled back
      // cleanly (restore + terminal cleanup durably completed) or it failed in
      // preflight before authority began. Absence of a journal is not proof — a
      // failed terminal fsync can leave settings committed with no artifacts, and
      // an unresolved journal/backups live under managed state. Everything else
      // Retains the runtime/state and surfaces as recovery-required.
      if (!hadRuntime) {
        if (e instanceof SettingsRolledBackError || e instanceof SettingsPreflightError) {
          await uninstallManagedRuntimeUnderLock({ L });
          throw e;
        }
        throw new InstallError(`settings transaction requires recovery; the managed runtime was kept so recovery evidence survives: ${e instanceof Error ? e.message : e}`);
      }
      throw e;
    }
  });
}

export interface UninstallRecorderInput {
  L: GmanLayout;
  adapter: AgentAdapter;
  cwd: string;
  purge?: boolean;
  /** Environment for the best-effort final health assertion. */
  env?: NodeJS.ProcessEnv;
  /** Test seam: overrides the final-assertion poster. */
  __postFinal?: (L: GmanLayout, env: NodeJS.ProcessEnv, adapter: AgentAdapter) => Promise<void>;
}
export interface UninstallRecorderResult {
  installed: boolean;
  settings: SettingsUninstallResult | null;
  runtime: UninstallResult | null;
}

/**
 * One-shot final:"uninstalled" post, sourced exclusively from the durable
 * final-facts snapshot the live channel persisted at its last successful post
 * or graceful stop. Non-durable observations (late records, the 24h
 * finalization window, the worker's live pause state) are never reconstructed
 * or defaulted: no fresh snapshot — because the daemon never reported, or the
 * snapshot is stale, malformed, or unsafe — means the uninstall final is
 * Skipped entirely.
 */
async function defaultPostFinalUninstalled(L: GmanLayout, env: NodeJS.ProcessEnv, adapter: AgentAdapter): Promise<void> {
  const { HealthChannel, journalWritable, readFinalFactsSnapshot, finalSnapshotUsable } = await import("../health/channel.ts");
  const { captureRootSafe } = await import("../delivery/bridge.ts");
  const snap = readFinalFactsSnapshot(L);
  if (!snap) return; // no durably-established facts, no final report
  // Bounded freshness: 0 <= age <= MAX — a stale or future-dated snapshot is
  // never current evidence.
  if (!finalSnapshotUsable(snap, Date.now())) return;
  const channel = new HealthChannel({
    L,
    env,
    adapter,
    source: {
      daemonState: () => ({ state: "not_running" as const }), // true: uninstall stopped it before this point
      finality: () => ({ open: snap.open, late: snap.late, finalized: { kind: "window24h" as const, value: snap.finalized_24h } }),
      queueDepth: () => snap.queue_depth,
      lastAckMs: () => snap.last_ack_ms,
      workerPausedReason: () => snap.worker_reason,
      pauseWorker: () => {},
      journalOk: () => journalWritable(L, () => captureRootSafe(L)), // live observation, still valid pre-removal
    },
  });
  await channel.postFinal("uninstalled");
}

export async function uninstallRecorder(input: UninstallRecorderInput): Promise<UninstallRecorderResult> {
  const { L, adapter, cwd, purge } = input;
  if (!lstatSafe(L.root)) return { installed: false, settings: null, runtime: null };
  // Same rule as every other lock acquirer: the full trusted root is validated
  // Before the writer lock — never create a .writer-lock through a symlinked or
  // otherwise unsafe GMAN_HOME.
  {
    const st = fs.lstatSync(L.root);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new InstallError(`GMAN_HOME is not a real directory (symlink or non-dir); refusing to uninstall through it: ${L.root}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid) throw new InstallError(`GMAN_HOME is not owned by the current user; refusing: ${L.root}`);
    if ((st.mode & 0o777) & 0o077) throw new InstallError(`GMAN_HOME has unsafe permissions (${(st.mode & 0o777).toString(8)}); refusing: ${L.root}`);
  }

  // One writer authority across recovery, the settings uninstall transaction, and
  // the runtime removal.
  return withWriterLock(L.lockFile, async () => {
    // A live daemon is stopped identity-safely before anything is removed —
    // uninstall never races live capture. Unsafe authority or a daemon that will
    // not die aborts with everything intact.
    const d = daemonState(L);
    if (d.state === "authority_unsafe") throw new InstallError(`daemon authority is unsafe (${d.error}); manual review required before uninstall`);
    if (d.state === "running" || d.state === "degraded") {
      const stop = stopDaemonCmd(L);
      if (!stop.ok && stop.reason !== "not_running_cleaned" && stop.reason !== "no_pidfile") throw new InstallError(`uninstall could not stop the running daemon (${stop.reason})`);
      if (!(await waitForExit(L))) throw new InstallError("uninstall: the daemon did not exit; retry or stop it manually");
    }
    if (lstatSafe(rotationJournalPath(L))) {
      throw new InstallError("a secret rotation is in progress (rotation journal present); finalize or recover it before uninstalling");
    }

    // Best-effort final health assertion: posted after the daemon
    // stopped (rule (c): final requires stopping/not_running) and before the
    // credential is removed. Never blocks or fails the uninstall.
    try {
      const postFinal = input.__postFinal ?? defaultPostFinalUninstalled;
      await postFinal(L, input.env ?? process.env, adapter);
    } catch {
      /* best-effort by contract */
    }

    // Converge a pending settings transaction before deciding what is installed.
    recoverSettingsInstall(L, cwd);

    // Settings first: it needs the manifest + launcher the runtime uninstall
    // removes. All identities are preflighted inside the transaction before any
    // mutation — a canonical-path mismatch (enrolled in a different repo) aborts
    // with the installation fully intact.
    const m = readManifest(L.manifestPath);
    const settings = m?.settings ? uninstallSettings({ L, adapter, cwd }) : null;

    const runtime = await uninstallManagedRuntimeUnderLock({ L, purge });
    return { installed: true, settings, runtime };
  });
}
