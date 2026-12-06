// The rotate-secret state machine over the approved
// RotationOrchestrator. The complete flow (both daemon states), run under the
// caller's writer lock:
//   stage, running:  begin (dual slots) → restart daemon → verify both slots
//                    live (auth-only probes) → switch header (+ manifest).
//   stage, stopped:  begin (dual slots) → switch header → next start loads both.
//   finalize:        requires a running daemon; newProven (current-daemon-bound
//                    ingest proof) → oldRevoked → restart → verify new non-401
//                    And old 401 live → finalize (clears rotation authority).
// Probes are auth-only (unsupported content-type after the auth gate): they can
// never ingest a record or advance the traffic watermark.
import { randomBytes } from "node:crypto";
import { RotationOrchestrator } from "../settings/rotation.ts";
import { makeReceiverAdapter, makeSettingsAdapter, readAcceptedSecrets, readRetiredState, retiredStatePresent, scrubRetiredSecrets, rotationJournalPath } from "../settings/rotation-adapters.ts";
import { daemonState, startDetachedUnderLock, stopDaemonCmd, waitForExit, authProbe } from "../daemon/control.ts";
import { fingerprint } from "../settings/secret-placement.ts";
import type { GmanLayout } from "../runtime/paths.ts";

export class RotateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RotateError";
  }
}

function orchestratorFor(L: GmanLayout, cwd: string): RotationOrchestrator {
  const receiver = makeReceiverAdapter(L, () => {
    const d = daemonState(L);
    return d.state === "running" ? { token: d.token, receiverPort: d.receiverPort } : null;
  });
  return new RotationOrchestrator(rotationJournalPath(L), receiver, makeSettingsAdapter(L, cwd), { trustedRoot: L.root });
}

/**
 * Converge an interrupted rotation from durable files (used by start + rotate
 * preflight). recover() retains authority at the terminal old_revoked phase when
 * durable state changed; this wrapper completes it: with no live daemon there is
 * nothing that can diverge (the next start loads the durable slots) → finalize;
 * with a live daemon, restart it (reloading the durable sole slot) and verify
 * live enforcement (survivor non-401, a non-slot canary 401) before finalize.
 * The revoked secret's plaintext no longer exists post-narrow, so the canary
 * proves the restarted receiver enforces auth strictly against the slot store.
 */
export async function recoverRotation(L: GmanLayout, cwd: string, env: NodeJS.ProcessEnv): Promise<"idle" | "converged"> {
  const o = orchestratorFor(L, cwd);
  const r = o.recover();
  if (o.phase() === "old_revoked") {
    const d = daemonState(L);
    if (d.state === "authority_unsafe") throw new RotateError(`daemon authority is unsafe (${d.error}); rotation authority retained`);
    if ((d.state === "running" || d.state === "degraded") && !o.liveVerified()) {
      // A live receiver may still accept the retired credential. Proof must be
      // Exact and attempt-bound: the protected retired record must carry this
      // rotation's attempt nonce and its secrets must fingerprint-match the
      // journal's expected retired fingerprint — a swapped-in unrelated secret
      // can never stand in for the actual revoked credential. Then restart
      // (reloading the durable sole slot) and verify the survivor is accepted
      // And each exact retired credential is rejected.
      const retired = readRetiredState(L);
      const expectedFp = o.retiredExpectedFp();
      const bound = retired != null && retired.attempt != null && retired.attempt === o.attempt() && retired.secrets.length > 0 && retired.secrets.every((s) => fingerprint(s) === expectedFp);
      if (!bound) {
        throw new RotateError("cannot prove live revocation: the retired-secret record is missing, unbound, or does not match this rotation attempt's expected fingerprint; rotation authority retained — manual review");
      }
      const { receiverPort } = await restartDaemonUnderLock(L, env, "recovery live verification");
      const survivor = readAcceptedSecrets(L)[0];
      await verifySlotLive(receiverPort, survivor, true, "surviving");
      for (const oldSecret of retired.secrets) await verifySlotLive(receiverPort, oldSecret, false, "retired (exact revoked credential)");
      o.noteLiveVerified(); // durable proof record before any cleanup
    }
    // Terminal order: proof recorded durably above → scrub the plaintext and
    // durably verify its absence → clear the journal last. A scrub failure
    // leaves the journal (recovery authority) intact for retry.
    scrubRetiredSecrets(L);
    o.finalize();
  } else if (o.phase() === "idle" && retiredStatePresent(L)) {
    // No journal = no rotation authority. Under the terminal ordering this state
    // only arises from the no-journal rollback path (begin's slot outran its
    // journal; no live receiver could have diverged) — scrub the orphan.
    scrubRetiredSecrets(L);
  }
  return r;
}

export function rotationPhase(L: GmanLayout, cwd: string): string {
  return orchestratorFor(L, cwd).phase();
}

async function restartDaemonUnderLock(L: GmanLayout, env: NodeJS.ProcessEnv, label: string): Promise<{ receiverPort: number }> {
  const before = daemonState(L);
  if (before.state === "running" || before.state === "degraded") {
    const stop = stopDaemonCmd(L);
    if (!stop.ok && stop.reason !== "not_running_cleaned" && stop.reason !== "no_pidfile") throw new RotateError(`could not stop the daemon for ${label}: ${stop.reason}`);
    if (!(await waitForExit(L))) throw new RotateError(`daemon did not exit for ${label}`);
  }
  const started = await startDetachedUnderLock(L, env);
  if (!started.ok || started.receiverPort === undefined) throw new RotateError(`daemon restart for ${label} failed: ${started.error ?? "unknown"}`);
  return { receiverPort: started.receiverPort };
}

async function verifySlotLive(port: number, secret: string, expectAccepted: boolean, label: string): Promise<void> {
  const status = await authProbe(port, secret);
  const accepted = status !== 401;
  if (accepted !== expectAccepted) {
    throw new RotateError(`live verification failed: the ${label} secret is ${accepted ? "accepted" : "rejected"} (expected ${expectAccepted ? "accepted" : "rejected"})`);
  }
}

export interface StageResult {
  daemonWasRunning: boolean;
  newSlotFingerprint: string;
}

/** Stage a rotation. Caller holds the writer lock. */
export async function rotateStage(L: GmanLayout, cwd: string, env: NodeJS.ProcessEnv): Promise<StageResult> {
  await recoverRotation(L, cwd, env); // converge anything interrupted first (live-verified)
  const o = orchestratorFor(L, cwd);
  if (o.phase() !== "idle") throw new RotateError(`a rotation is already in progress (phase '${o.phase()}'); finalize it or let recovery converge`);

  // A degraded daemon is live authority, not "stopped": its in-memory receiver
  // may still serve only the old slot, so switching the header without a proven
  // dual-slot restart would break capture. Refuse until it is healthy or stopped.
  const pre = daemonState(L);
  if (pre.state === "degraded") throw new RotateError(`the daemon is degraded (${pre.reason}); restart or stop it before rotating`);
  if (pre.state === "authority_unsafe") throw new RotateError(`daemon authority is unsafe (${pre.error}); manual review required before rotating`);

  const oldSecret = readAcceptedSecrets(L)[0];
  const newSecret = randomBytes(32).toString("base64url");
  o.begin(newSecret); // durable: both slots accepted

  const running = pre.state === "running";
  if (running) {
    // The live receiver must accept both slots before Claude's header switches.
    const { receiverPort } = await restartDaemonUnderLock(L, env, "dual-slot activation");
    await verifySlotLive(receiverPort, oldSecret, true, "old");
    await verifySlotLive(receiverPort, newSecret, true, "new");
  }
  // Header switch is safe now: a running receiver serves both slots (verified);
  // a stopped one loads both at its next start — no outage window either way.
  o.claudeUpdated();
  return { daemonWasRunning: running, newSlotFingerprint: fingerprint(newSecret) };
}

export interface FinalizeResult {
  newSlotFingerprint: string;
}

/** Finalize a staged rotation. Caller holds the writer lock. Requires a running daemon (proof is current-daemon-bound). */
export async function rotateFinalize(L: GmanLayout, cwd: string, env: NodeJS.ProcessEnv): Promise<FinalizeResult> {
  const o = orchestratorFor(L, cwd);
  if (o.phase() !== "claude_updated") throw new RotateError(`nothing to finalize (phase '${o.phase()}')`);
  const d = daemonState(L);
  if (d.state !== "running") throw new RotateError("finalize requires a RUNNING daemon: ingest proof is bound to the current daemon (start it, generate traffic with the new secret, then retry)");

  const accepted = readAcceptedSecrets(L);
  if (accepted.length !== 2) throw new RotateError(`expected exactly two accepted slots at finalize, have ${accepted.length}`);
  const [oldSecret, newSecret] = accepted;
  // The credential we are about to verify-revoked must be the journal's retired one.
  if (fingerprint(oldSecret) !== o.retiredExpectedFp()) throw new RotateError("the primary accepted slot does not match the rotation's recorded old fingerprint; manual review");

  o.newProven(); // throws unless real ingested traffic authenticated by the new slot, bound to this daemon token+port, is on record
  o.oldRevoked(); // durable: new-only (retired record attempt-bound by the orchestrator)

  // The live receiver must actually enforce the revocation: new accepted and the exact old credential rejected.
  const { receiverPort } = await restartDaemonUnderLock(L, env, "old-slot revocation");
  await verifySlotLive(receiverPort, newSecret, true, "new");
  await verifySlotLive(receiverPort, oldSecret, false, "old (revoked)");
  o.noteLiveVerified(); // durable proof record

  // Terminal order: proof recorded → scrub + durably verify absence → clear last.
  scrubRetiredSecrets(L);
  o.finalize();
  return { newSlotFingerprint: fingerprint(newSecret) };
}
