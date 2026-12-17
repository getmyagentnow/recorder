// Daemon lifecycle control. Detached start uses an
// explicit nonce handoff: the public verb holds the writer lock, writes a
// single-use attempt-bound startup record, spawns the recorded interpreter on
// the hidden `__daemon <nonce>` verb (which never touches the writer lock),
// and releases only after matching child PID + nonce + a fresh heartbeat. A
// failed activation kills the child and removes the record — no ambiguous
// "starting" authority survives. The daemon's bind is authoritative: a port
// collision is a typed safe failure whose remediation is `gman install
// --new-port`, never a silent reallocation.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { Orchestrator } from "../../../gman-hooks/src/runtime/orchestrator.ts";
import { stopDaemon, readPidAuthority, readHeartbeatAuthority, isAlive } from "../../../gman-hooks/src/runtime/lifecycle.ts";
import { capturePaths, resolveRecorderDelivery, captureRootSafe } from "../delivery/bridge.ts";
import { readReceiverPort } from "../runtime/receiver-config.ts";
import { readAcceptedSecrets } from "../settings/rotation-adapters.ts";
import { readManifest } from "../runtime/manifest.ts";
import { revalidateInterpreter } from "../runtime/node-interpreter.ts";
import { currentLauncher } from "../lifecycle/promote.ts";
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists, lstatSafe } from "../runtime/secure-io.ts";
import { fingerprint } from "../settings/secret-placement.ts";
import type { GmanLayout } from "../runtime/paths.ts";

export class DaemonControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonControlError";
  }
}

const startupPath = (L: GmanLayout) => path.join(L.stateDir, "startup.json");
export const HEARTBEAT_FRESH_MS = 5000;

interface StartupRecord {
  nonce: string;
  port: number | null;
  slots_fp: string; // fingerprint over the ordered accepted-slot fingerprints
  delivery_class: "ready" | "paused";
}

function configFingerprints(L: GmanLayout, env: NodeJS.ProcessEnv): Omit<StartupRecord, "nonce"> {
  const port = readReceiverPort(L);
  const slots_fp = fingerprint(JSON.stringify(readAcceptedSecrets(L).map(fingerprint)));
  const delivery_class = resolveRecorderDelivery(L, env).status;
  return { port, slots_fp, delivery_class };
}

function readStartupRecord(L: GmanLayout): StartupRecord | null {
  const raw = readOwnedFileIfExists(startupPath(L), L.root, 0o600);
  if (raw == null) return null;
  try {
    const o = JSON.parse(raw.toString("utf8"));
    if (typeof o?.nonce !== "string" || !o.nonce) return null;
    return o as StartupRecord;
  } catch {
    return null;
  }
}
/**
 * Verified + durable removal — single-use means provably and durably gone: a
 * surviving record throws (writer lock still held), and the parent directory is
 * fsynced so the nonce cannot resurrect after a crash and be replayed.
 */
function removeStartupRecord(L: GmanLayout): void {
  try {
    if (lstatSafe(startupPath(L))) fs.unlinkSync(startupPath(L));
  } catch {
    /* verified below */
  }
  if (lstatSafe(startupPath(L))) throw new DaemonControlError(`startup record could not be verifiably removed (single-use nonce would survive): ${startupPath(L)}`);
  const dfd = fs.openSync(path.dirname(startupPath(L)), "r");
  try {
    fs.fsyncSync(dfd);
  } catch {
    throw new DaemonControlError(`startup-record removal is not durable (state dir fsync failed): ${path.dirname(startupPath(L))}`);
  } finally {
    fs.closeSync(dfd);
  }
}

/**
 * Complete a proven activation by consuming the single-use startup record. If
 * consumption fails, the activated child must not survive: it is reaped (and
 * termination verified) so the CLI's failure report matches reality — never a
 * running daemon behind a "failed" command — and the surviving record stays as
 * typed recovery authority.
 */
export async function completeActivation(L: GmanLayout, childPid: number | undefined): Promise<void> {
  try {
    removeStartupRecord(L);
  } catch (e) {
    await reapChild(childPid);
    const stillAlive = childPid !== undefined && isAlive(childPid);
    throw new DaemonControlError(
      `daemon activated but the single-use startup record could not be consumed (${e instanceof Error ? e.message : e}); ` +
        (stillAlive ? `the child (pid ${childPid}) could NOT be terminated — manual review required; ` : "the child was stopped; ") +
        "the startup record is retained as recovery authority"
    );
  }
}

export type DaemonState =
  | { state: "running"; pid: number; token: string; receiverPort: number }
  | { state: "degraded"; pid: number; token: string; reason: string }
  | { state: "not_running" }
  | { state: "authority_unsafe"; error: string };

/**
 * Evidence-driven daemon state. A heartbeat alone is never daemon identity:
 * running/degraded require both authority files — a valid pidfile and a fresh
 * heartbeat whose pid + token match it. A fabricated heartbeat (even naming a
 * live pid) without the matching pidfile reads as not_running. Unsafe/corrupt
 * authority in either file is its own typed state, never absence.
 */
export function daemonState(L: GmanLayout, nowMs: number = Date.now()): DaemonState {
  const hbR = readHeartbeatAuthority(L.root);
  if (hbR.state === "unsafe_or_corrupt") return { state: "authority_unsafe", error: `heartbeat: ${hbR.error}` };
  if (hbR.state === "absent") return { state: "not_running" };
  const hb = hbR.record;
  if (nowMs - hb.updatedMs > HEARTBEAT_FRESH_MS) return { state: "not_running" };
  if (typeof hb.token !== "string" || !hb.token) return { state: "not_running" }; // token-less (pipeline-shell) heartbeat never reads as a daemon
  const pidR = readPidAuthority(L.root);
  if (pidR.state === "unsafe_or_corrupt") return { state: "authority_unsafe", error: `pidfile: ${pidR.error}` };
  if (pidR.state === "absent") return { state: "not_running" }; // heartbeat without pidfile is NOT identity
  if (pidR.record.pid !== hb.pid || pidR.record.token !== hb.token) return { state: "not_running" }; // cross-file identity must agree
  if (!isAlive(hb.pid)) return { state: "not_running" };
  if (hb.degraded || !hb.receiverListening) return { state: "degraded", pid: hb.pid, token: hb.token, reason: hb.degradedReason ?? "receiver_not_listening" };
  if (!Number.isInteger(hb.receiverPort) || hb.receiverPort < 1 || hb.receiverPort > 65535) return { state: "degraded", pid: hb.pid, token: hb.token, reason: "heartbeat_missing_port" };
  return { state: "running", pid: hb.pid, token: hb.token, receiverPort: hb.receiverPort };
}

/** True iff the verified current daemon holds `port` (fresh heartbeat, matching bound port). */
export function daemonHoldsPort(L: GmanLayout, port: number): boolean {
  const d = daemonState(L);
  return d.state === "running" && d.receiverPort === port;
}

function buildOrchestrator(L: GmanLayout, env: NodeJS.ProcessEnv, startupNonce?: string): Orchestrator {
  const port = readReceiverPort(L);
  if (port == null) throw new DaemonControlError("no receiver port is recorded; run: gman install");
  return new Orchestrator({
    paths: capturePaths(L),
    delivery: resolveRecorderDelivery(L, env),
    // `gman init` turns telemetry on machine-wide (user settings) while hooks are
    // per project, so only sessions that also produced hook records are kept.
    requireHookEvidence: readManifest(L.manifestPath)?.init?.scope === "project",
    receiverPort: port,
    localSecret: readAcceptedSecrets(L),
    ...(startupNonce ? { startupNonce } : {}),
  });
}

/** Shared preflight for any daemon start: safe root + committed install + revalidated interpreter. */
export function startPreflight(L: GmanLayout): { nodePath: string; launcher: string } {
  if (!captureRootSafe(L)) throw new DaemonControlError("the managed home is missing or unsafe; run: gman install");
  if (!readManifest(L.manifestPath)) throw new DaemonControlError("no committed install; run: gman install");
  const launcher = currentLauncher(L);
  const rec = revalidateInterpreter(L.runtimePath);
  return { nodePath: rec.node_path, launcher };
}

/**
 * Foreground core: validate + Orchestrator.start(). The caller holds the writer
 * lock only through this call and releases it afterwards — never for the
 * daemon's lifetime.
 */
export async function startForegroundUnderLock(L: GmanLayout, env: NodeJS.ProcessEnv): Promise<Orchestrator> {
  startPreflight(L);
  const orch = buildOrchestrator(L, env);
  await orch.start(); // binds the recorded port; collision throws (degraded heartbeat written)
  return orch;
}

/** The hidden `__daemon <nonce>` child body. Never touches the writer lock. */
export async function runDaemonChild(L: GmanLayout, nonce: string, env: NodeJS.ProcessEnv): Promise<Orchestrator> {
  const rec = readStartupRecord(L);
  if (!rec || rec.nonce !== nonce) throw new DaemonControlError("no valid startup record for this nonce; refusing (single-use handoff)");
  // Config must still match what the parent snapshotted under the writer lock.
  const cur = configFingerprints(L, env);
  if (cur.port !== rec.port || cur.slots_fp !== rec.slots_fp || cur.delivery_class !== rec.delivery_class) {
    throw new DaemonControlError("durable config changed since the startup record was written; refusing stale activation");
  }
  const orch = buildOrchestrator(L, env, nonce);
  await orch.start(); // acquires the separate daemon singleton
  return orch;
}

export interface DetachedStartResult {
  ok: boolean;
  pid?: number;
  receiverPort?: number;
  alreadyRunning?: boolean;
  error?: string;
}

/**
 * Detached start body — the caller must hold the writer lock for the whole
 * sequence (snapshot → spawn __daemon → proven activation) and release after.
 */
export async function startDetachedUnderLock(L: GmanLayout, env: NodeJS.ProcessEnv, opts: { timeoutMs?: number } = {}): Promise<DetachedStartResult> {
  const pre = startPreflight(L);
  const existing = daemonState(L);
  if (existing.state === "authority_unsafe") return { ok: false, error: `daemon authority is unsafe (${existing.error}); manual review required` };
  if (existing.state === "running") return { ok: true, alreadyRunning: true, pid: existing.pid, receiverPort: existing.receiverPort };

  const nonce = randomBytes(12).toString("hex");
  const record: StartupRecord = { nonce, ...configFingerprints(L, env) };
  safeWriteFileAtomic(startupPath(L), JSON.stringify(record, null, 2) + "\n", { mode: 0o600, trustedRoot: L.root });

  const child = spawn(pre.nodePath, [pre.launcher, "__daemon", nonce], { detached: true, stdio: "ignore", env: { ...env, GMAN_HOME: L.root } });
  child.unref();
  const childPid = child.pid;

  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  while (Date.now() < deadline) {
    const hbR = readHeartbeatAuthority(L.root);
    if (hbR.state === "valid") {
      const hb = hbR.record;
      // Proven activation: Our child's pid + our nonce + fresh listening heartbeat.
      if (hb.pid === childPid && hb.startupNonce === nonce && Date.now() - hb.updatedMs <= HEARTBEAT_FRESH_MS) {
        if (hb.receiverListening && !hb.degraded) {
          await completeActivation(L, childPid); // consume the single-use record; on failure the child is reaped, never left live behind a failed command
          return { ok: true, pid: childPid, receiverPort: hb.receiverPort };
        }
        if (hb.degraded) {
          // Typed safe failure (e.g. receiver_bind_failed): the child released
          // its singleton; clean up the attempt fully.
          await reapChild(childPid);
          removeStartupRecord(L);
          return { ok: false, error: `${hb.degradedReason ?? "degraded"} — if the recorded port is taken by another process, repair with: gman install --new-port` };
        }
      }
    }
    await sleep(100);
  }
  // Timeout: no ambiguous "starting" authority survives.
  await reapChild(childPid);
  removeStartupRecord(L);
  return { ok: false, error: "daemon did not prove activation within the startup window" };
}

/**
 * Bounded child reap: SIGTERM → wait → SIGKILL → wait. The waits are async —
 * a synchronous pause would block the event loop, our own spawned child's exit
 * event would never be processed, and the zombie would keep answering
 * kill(pid, 0) forever (falsely reading as "could not be terminated").
 */
export async function reapChild(pid: number | undefined, waitMs = 1500): Promise<void> {
  if (!pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    await sleep(50);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline) {
    if (!isAlive(pid)) return;
    await sleep(50);
  }
}

export function stopDaemonCmd(L: GmanLayout): { ok: boolean; reason: string } {
  return stopDaemon(L.root, Date.now());
}

/** Bounded wait for a signalled daemon to actually die. */
export async function waitForExit(L: GmanLayout, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pidR = readPidAuthority(L.root);
    if (pidR.state === "absent") return true;
    if (pidR.state === "valid" && !isAlive(pidR.record.pid)) return true;
    if (pidR.state === "unsafe_or_corrupt") return false;
    await sleep(100);
  }
  return false;
}

/**
 * Stop the running daemon and return once its process is gone, so nothing started next can find it
 * still holding the port and report it as the new one. One that hangs (a delivery that won't
 * finish) is killed after `graceMs`: everything it has accepted is already on disk.
 */
export async function stopRunningDaemon(L: GmanLayout, graceMs = 10_000): Promise<{ ok: true } | { ok: false; error: string }> {
  const d = daemonState(L);
  if (d.state !== "running" && d.state !== "degraded") return { ok: true };
  const r = stopDaemonCmd(L);
  if (!r.ok && r.reason !== "no_pidfile" && r.reason !== "not_running_cleaned") return { ok: false, error: `couldn't stop the running recorder (${r.reason})` };
  const deadline = Date.now() + graceMs;
  while (isAlive(d.pid) && Date.now() < deadline) await sleep(50);
  if (isAlive(d.pid)) await reapChild(d.pid);
  return isAlive(d.pid) ? { ok: false, error: `the running recorder (pid ${d.pid}) didn't stop` } : { ok: true };
}

/**
 * Auth-only probe: a request whose content-type the receiver rejects after the
 * auth gate — 401 proves auth-fail, any other status proves auth-pass, and
 * nothing is ever ingested (the proof channel stays untouched).
 */
export function authProbe(port: number, secret: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      // agent:false + Connection: close — a rejected request may tear its socket
      // down server-side; a probe must never share a keep-alive connection.
      { host: "127.0.0.1", port, method: "POST", path: "/v1/logs", agent: false, headers: { "x-gman-local-secret": secret, "content-type": "text/plain", connection: "close" }, timeout: 3000 },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new DaemonControlError("auth probe timed out"));
    });
    // Empty body: the auth verdict is decided on headers alone, so the reply
    // cannot race a body write, and there is nothing that could ever be ingested.
    req.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
