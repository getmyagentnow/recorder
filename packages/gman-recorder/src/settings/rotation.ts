// Bounded dual-secret rotation as an evidence-driven
// state machine. Each phase advance is conditioned on observable side-effect
// state from injectable adapters (receiver dual-slot, atomic settings-header
// read-back, new-slot-authenticated traffic proof). Transitions are enforced
// (no skip/reorder/repeat; finalize requires old_revoked).
//
// Governing recovery rule: after any interruption — especially "side effect
// succeeded, phase write did not" — recovery inspects the actual receiver /
// settings fixtures and reconciles the complete cross-product of {accepted slot
// set} × {installed header} × {journal phase}. Slot count alone is never trusted:
// the journal is not cleared until the sole accepted slot equals the installed
// header (verified by read-back). A split state that cannot be made consistent
// (no accepted slot, unrelated slots, unrecoverable secret, header that will not
// switch) stops with a typed RotationRecoveryError and the journal is retained.
//
// The new-secret traffic proof is bound to this attempt via a monotonic traffic
// watermark captured at `begin`; traffic for a reused fingerprint observed before
// the attempt never counts. Adapter ops are idempotent, bound to the expected
// Fingerprint (never the raw secret), and safe to retry after process loss.
// Secrets live only in the adapters' own state; the journal carries phase +
// fingerprints + a numeric watermark.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { safeWriteFileAtomic, assertContainedNoFollow } from "./atomic-write.ts";

export const fp = (s: string): string => "sha256:" + createHash("sha256").update(s, "utf8").digest("hex");

/** Rotation is in a split state that cannot be safely reconciled; journal retained. */
export class RotationRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RotationRecoveryError";
  }
}

export interface ReceiverAdapter {
  /** Fingerprints of the secrets the receiver currently accepts (observable). */
  activeSlotFingerprints(): string[];
  /** Recover the secret for a fingerprint from the receiver's durable slot store. */
  secretForFingerprint(fpv: string): string | null;
  /** Add a secret slot (idempotent by fingerprint). */
  addSlot(secret: string): void;
  /** Replace the accepted set (idempotent). `attempt` binds any retired-secret record this narrowing produces to the rotation attempt. */
  setSlots(secrets: string[], attempt?: string): void;
  /** Monotonic watermark over observed traffic; captured at `begin` to bind proof to this attempt. */
  trafficWatermark(): number;
  /** True iff traffic authenticated by `fpv` was observed after `sinceWatermark` (this attempt only). */
  trafficProvenForFingerprint(fpv: string, sinceWatermark: number): boolean;
}
export interface SettingsAdapter {
  /** Write the Claude header carrying `secret` (idempotent). */
  writeHeader(secret: string): void;
  /** Fingerprint of the currently-installed header secret (observable, no secret). */
  readHeaderFingerprint(): string | null;
}

export type Phase = "both_accepted" | "claude_updated" | "new_proven" | "old_revoked";
interface Journal {
  phase: Phase;
  /** Attempt nonce minted at begin(); binds protected retired-secret state to this rotation. */
  attempt: string;
  old_fp: string;
  new_fp: string;
  proof_since?: number; // traffic watermark at begin — proof must be newer than this
  /** Durable record that live revocation verification succeeded (terminal ordering: proof → scrub → clear). */
  live_verified?: boolean;
}

function lstatSafe(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

// Injectable uid seam for deterministic wrong-owner tests where CI cannot chown.
let _getuid: () => number = () => (typeof process.getuid === "function" ? process.getuid() : -1);
export function __setGetuidForTest(fn: (() => number) | null): void {
  _getuid = fn ?? (() => (typeof process.getuid === "function" ? process.getuid() : -1));
}

const SHA_RE = /^sha256:[0-9a-f]{64}$/;
const HEX_RE = /^[0-9a-f]+$/;
const PHASES: readonly Phase[] = ["both_accepted", "claude_updated", "new_proven", "old_revoked"];

export interface RotationOrchestratorOpts {
  /** Mandatory: every read, write, and clear of this authority store runs a full no-follow containment walk under this root. */
  trustedRoot: string;
  __failClear?: boolean;
  __failClearFsync?: boolean;
}

export class RotationOrchestrator {
  constructor(
    private readonly journalPath: string,
    private readonly receiver: ReceiverAdapter,
    private readonly settings: SettingsAdapter,
    private readonly opts: RotationOrchestratorOpts
  ) {
    if (!opts?.trustedRoot) throw new RotationRecoveryError("a trustedRoot is mandatory for the rotation authority store");
  }

  /**
   * Full no-follow containment walk from the trusted root. A symlinked or
   * otherwise unsafe intermediate (e.g. a swapped state/ directory) is refused —
   * O_NOFOLLOW alone only protects the final component. A missing intermediate
   * is proven absence (the journal cannot exist through it).
   */
  private containedStat(p: string): fs.Stats | null {
    try {
      return assertContainedNoFollow(p, this.opts.trustedRoot);
    } catch (e: any) {
      if (/path component is missing/.test(e?.message ?? "")) return null;
      throw new RotationRecoveryError(`rotation journal path is unsafe (${e?.message ?? e}); refusing`);
    }
  }

  /**
   * Hardened authority read. The journal drives secret-slot and recovery
   * transitions, so its bytes are read once through a no-follow descriptor and
   * accepted only from an owned regular 0600 file with a fully-validated schema
   * (phase enum, hex attempt nonce, distinct sha256 fingerprints, non-negative
   * integer watermark, live_verified legal only in the terminal old_revoked
   * phase). Verified ENOENT → null; everything else unsafe/invalid → typed
   * RotationRecoveryError with the file retained — a crafted journal can never
   * become state-machine authority.
   */
  private read(): Journal | null {
    // (1) full containment walk (intermediates included) from the trusted root.
    const walked = this.containedStat(this.journalPath);
    if (walked === null) return null; // verified absent under the trusted walk
    // (2) No-follow open, then bind the walked identity to the descriptor
    //     (dev/inode): a file swapped in between walk and open is refused.
    let fd: number;
    try {
      fd = fs.openSync(this.journalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (e: any) {
      if (e?.code === "ENOENT") return null;
      throw new RotationRecoveryError(e?.code === "ELOOP" ? `rotation journal is symlinked; refusing: ${this.journalPath}` : `rotation journal is unreadable (${e?.code ?? "?"}): ${this.journalPath}`);
    }
    let raw: string;
    try {
      const st = fs.fstatSync(fd);
      if (st.dev !== walked.dev || st.ino !== walked.ino) throw new RotationRecoveryError(`rotation journal changed identity between the containment walk and the open; refusing: ${this.journalPath}`);
      if (!st.isFile()) throw new RotationRecoveryError(`rotation journal is not a regular file: ${this.journalPath}`);
      const uid = _getuid();
      if (uid >= 0 && st.uid !== uid) throw new RotationRecoveryError(`rotation journal is not owned by the current user: ${this.journalPath}`);
      if ((st.mode & 0o777) !== 0o600) throw new RotationRecoveryError(`rotation journal has unsafe mode ${(st.mode & 0o777).toString(8)} (want 600): ${this.journalPath}`);
      raw = fs.readFileSync(fd, "utf8"); // the exact validated descriptor's bytes — read once
    } finally {
      fs.closeSync(fd);
    }
    let o: any;
    try {
      o = JSON.parse(raw);
    } catch {
      throw new RotationRecoveryError("rotation journal is not valid JSON; retained for review");
    }
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new RotationRecoveryError("rotation journal is malformed; retained for review");
    if (!PHASES.includes(o.phase)) throw new RotationRecoveryError(`rotation journal phase is invalid: ${String(o.phase)}`);
    if (typeof o.attempt !== "string" || !o.attempt || !HEX_RE.test(o.attempt)) throw new RotationRecoveryError("rotation journal attempt nonce is malformed");
    if (!SHA_RE.test(o.old_fp) || !SHA_RE.test(o.new_fp)) throw new RotationRecoveryError("rotation journal fingerprints are malformed");
    if (o.old_fp === o.new_fp) throw new RotationRecoveryError("rotation journal fingerprints are equal; invalid rotation");
    if (o.proof_since !== undefined && (!Number.isInteger(o.proof_since) || o.proof_since < 0)) throw new RotationRecoveryError("rotation journal watermark is invalid");
    if (o.live_verified !== undefined && o.live_verified !== true) throw new RotationRecoveryError("rotation journal live_verified is malformed");
    if (o.live_verified === true && o.phase !== "old_revoked") throw new RotationRecoveryError("rotation journal live_verified is only legal in the terminal old_revoked phase");
    return o as Journal;
  }
  private write(j: Journal): void {
    safeWriteFileAtomic(this.journalPath, JSON.stringify(j, null, 2) + "\n", {
      mode: 0o600,
      requireExistingMode: 0o600,
      trustedRoot: this.opts.trustedRoot,
    });
  }
  /**
   * Crash-durable clear: validate the target (no-follow), unlink, verify
   * absence, then fsync the parent directory. A failed fsync surfaces
   * durability uncertainty as a typed error and never reports completion — a
   * resurrected journal after the retired credentials were scrubbed would be
   * authority that can no longer reproduce its proof.
   */
  private clear(): void {
    // Full containment walk revalidated immediately before unlink — a symlinked
    // intermediate (or final) can never route the unlink to an external file.
    const walked = this.containedStat(this.journalPath); // typed refusal on any unsafe component
    try {
      if (!this.opts.__failClear && walked) fs.unlinkSync(this.journalPath);
    } catch {
      /* fall through to the absence check */
    }
    if (this.containedStat(this.journalPath)) {
      throw new RotationRecoveryError(`rotation journal could not be removed; a stale in-progress rotation remains: ${this.journalPath}`);
    }
    // Durable removal: fsync the walk-validated parent directory.
    const parent = path.dirname(this.journalPath);
    try {
      assertContainedNoFollow(parent, this.opts.trustedRoot);
    } catch (e: any) {
      throw new RotationRecoveryError(`rotation journal removal durability is UNKNOWN (parent is unsafe: ${e?.message ?? e}); recovery required`);
    }
    let dfd: number;
    try {
      dfd = fs.openSync(parent, "r");
    } catch {
      throw new RotationRecoveryError(`rotation journal removal durability is UNKNOWN (parent dir unopenable); recovery required: ${this.journalPath}`);
    }
    try {
      if (this.opts.__failClearFsync) throw new Error("simulated fsync failure");
      fs.fsyncSync(dfd);
    } catch {
      throw new RotationRecoveryError(`rotation journal removal durability is UNKNOWN (parent fsync failed); recovery required: ${this.journalPath}`);
    } finally {
      fs.closeSync(dfd);
    }
  }
  private require(expected: Phase): Journal {
    const j = this.read();
    if ((j?.phase ?? "idle") !== expected) throw new Error(`invalid rotation transition: expected phase '${expected}', have '${j?.phase ?? "idle"}'`);
    return j!;
  }
  private slotsEqual(expected: string[]): boolean {
    const a = new Set(this.receiver.activeSlotFingerprints());
    return a.size === expected.length && expected.every((f) => a.has(f));
  }
  phase(): Phase | "idle" {
    return this.read()?.phase ?? "idle";
  }
  /** The attempt nonce of the in-flight rotation (null when idle). */
  attempt(): string | null {
    return this.read()?.attempt ?? null;
  }
  /** The fingerprint the retired credential must carry (the journal's old_fp; null when idle). */
  retiredExpectedFp(): string | null {
    return this.read()?.old_fp ?? null;
  }
  /** True once live revocation was verified and durably recorded for this attempt. */
  liveVerified(): boolean {
    return this.read()?.live_verified === true;
  }
  /** Durably record that live revocation verification succeeded (before any scrub/clear). */
  noteLiveVerified(): void {
    const j = this.require("old_revoked");
    this.write({ ...j, live_verified: true });
  }

  begin(newSecret?: string): void {
    if (this.read()) throw new Error("rotation already in progress");
    const active = this.receiver.activeSlotFingerprints();
    if (active.length !== 1) throw new Error(`expected exactly one active slot before rotation, have ${active.length}`);
    const oldFp = active[0];
    if (this.settings.readHeaderFingerprint() !== oldFp) {
      throw new Error("refusing to begin rotation: the installed header does not equal the sole active slot (inconsistent baseline)");
    }
    const proofSince = this.receiver.trafficWatermark(); // bind proof to this attempt
    const nw = newSecret ?? randomBytes(16).toString("hex");
    const newFp = fp(nw);
    if (newFp === oldFp) throw new Error("new secret equals the current secret");
    this.receiver.addSlot(nw); // side effect: now accepts old + new
    if (!this.slotsEqual([oldFp, newFp])) throw new Error("receiver did not activate both slots");
    this.write({ phase: "both_accepted", attempt: randomBytes(8).toString("hex"), old_fp: oldFp, new_fp: newFp, proof_since: proofSince });
  }

  claudeUpdated(): void {
    const j = this.require("both_accepted");
    if (!this.slotsEqual([j.old_fp, j.new_fp])) throw new Error("receiver slots drifted from {old,new} before updating the header");
    const secret = this.receiver.secretForFingerprint(j.new_fp);
    if (!secret) throw new Error("new secret missing from receiver slot store");
    this.settings.writeHeader(secret); // side effect
    if (this.settings.readHeaderFingerprint() !== j.new_fp) throw new Error("settings header did not switch to the new secret");
    this.write({ ...j, phase: "claude_updated" });
  }

  newProven(): void {
    const j = this.require("claude_updated");
    // reassert the expected header + exact slot set before advancing.
    if (!this.slotsEqual([j.old_fp, j.new_fp])) throw new Error("receiver slots drifted from {old,new} before proving the new slot");
    if (this.settings.readHeaderFingerprint() !== j.new_fp) throw new Error("header is not on the new secret before proving the new slot");
    if (j.proof_since == null || !this.receiver.trafficProvenForFingerprint(j.new_fp, j.proof_since)) {
      throw new Error("no traffic authenticated by the new slot (this attempt) has been observed");
    }
    this.write({ ...j, phase: "new_proven" });
  }

  oldRevoked(): void {
    const j = this.require("new_proven");
    // reassert the exact {old,new} slot set before narrowing — never overwrite
    // an unrelated or missing slot configuration.
    if (!this.slotsEqual([j.old_fp, j.new_fp])) throw new Error("receiver slots drifted from {old,new} before revoking old");
    if (this.settings.readHeaderFingerprint() !== j.new_fp) throw new Error("header is not on the new secret before revoking old");
    const secret = this.receiver.secretForFingerprint(j.new_fp);
    if (!secret) throw new Error("new secret missing from receiver slot store");
    this.receiver.setSlots([secret], j.attempt); // side effect: only new accepted (retired record attempt-bound)
    if (!this.slotsEqual([j.new_fp])) throw new Error("receiver did not narrow to the new slot only");
    this.write({ ...j, phase: "old_revoked" });
  }

  finalize(): void {
    const j = this.require("old_revoked");
    // never clear until the sole accepted slot equals the observed header.
    if (!this.slotsEqual([j.new_fp]) || this.settings.readHeaderFingerprint() !== j.new_fp) {
      throw new Error("refusing to finalize: the sole accepted slot and installed header do not both equal the new secret");
    }
    this.clear(); // rotation complete; new is the sole slot
  }

  /**
   * Converge from durable files after interruption by reconciling the full
   * cross-product of accepted slots × installed header × journal phase. Rolls
   * forward when the new secret is durable and proven; reconciles the header to
   * the sole accepted slot; and stops with a retained journal when the state
   * cannot be made consistent — never assumes a side effect failed because the
   * journal lags, and never clears the journal on slot count alone.
   */
  recover(): "idle" | "converged" {
    const activeArr = this.receiver.activeSlotFingerprints();
    const active = new Set(activeArr);
    const headerFp = this.settings.readHeaderFingerprint();
    const j = this.read();

    if (!j) {
      // No journal → steady state, unless begin's addSlot outran its journal write.
      if (active.size <= 1) return "idle";
      if (active.size === 2) {
        if (headerFp && active.has(headerFp)) {
          const keep = this.receiver.secretForFingerprint(headerFp);
          if (keep) {
            this.receiver.setSlots([keep]); // roll back the pending slot
            if (!this.slotsEqual([headerFp])) throw new RotationRecoveryError("failed to roll back to the header's current slot");
            return "converged";
          }
        }
        throw new RotationRecoveryError("two accepted slots without a journal or a resolvable header; manual review required");
      }
      throw new RotationRecoveryError(`unexpected active-slot count ${active.size} without a journal; manual review required`);
    }

    const { old_fp: oldFp, new_fp: newFp } = j;

    if (active.size === 0) {
      throw new RotationRecoveryError("no accepted receiver slot; cannot reconcile without locking out the recorder — manual review required");
    }

    if (active.size === 1) {
      const sole = activeArr[0];
      if (sole !== oldFp && sole !== newFp) {
        throw new RotationRecoveryError("the sole accepted slot matches neither rotation fingerprint; manual review required");
      }
      const soleSecret = this.receiver.secretForFingerprint(sole);
      if (!soleSecret) throw new RotationRecoveryError("the accepted slot has no recoverable secret; manual review required");
      // The installed header must equal the sole accepted slot before terminating.
      if (headerFp !== sole) {
        this.settings.writeHeader(soleSecret);
        if (this.settings.readHeaderFingerprint() !== sole) {
          throw new RotationRecoveryError("failed to reconcile the installed header to the sole accepted slot");
        }
      }
      // Durable state is reconciled, but a live receiver may still be serving the
      // pre-recovery slot set. Retain authority in the terminal old_revoked phase
      // (with new_fp = the surviving slot, whichever direction recovery took);
      // only finalize() — after the caller restarts the daemon and verifies the
      // live slot set — clears the journal.
      this.write({ attempt: j.attempt, old_fp: sole === newFp ? oldFp : newFp, new_fp: sole, ...(j.proof_since != null ? { proof_since: j.proof_since } : {}), phase: "old_revoked" });
      return "converged";
    }

    if (active.size === 2) {
      if (!(active.has(oldFp) && active.has(newFp))) {
        throw new RotationRecoveryError("two accepted slots that are not the rotation's {old,new}; manual review required");
      }
      const newSecret = this.receiver.secretForFingerprint(newFp);
      if (!newSecret) throw new RotationRecoveryError("the new slot is present but its secret is unrecoverable; manual review required");
      // Move the header onto the new secret (idempotent; both still accepted → safe), read-back verified.
      if (headerFp !== newFp) {
        this.settings.writeHeader(newSecret);
        if (this.settings.readHeaderFingerprint() !== newFp) {
          throw new RotationRecoveryError("failed to move the installed header onto the new secret during recovery");
        }
      }
      const proven = j.proof_since != null && this.receiver.trafficProvenForFingerprint(newFp, j.proof_since);
      if (proven) {
        this.receiver.setSlots([newSecret], j.attempt); // revoke old (durably; retired record attempt-bound)
        if (!this.slotsEqual([newFp])) throw new RotationRecoveryError("failed to narrow to the new slot during recovery");
        // Durable narrow done — but a live receiver may still accept {old,new}.
        // Retain authority at old_revoked; the caller must restart + verify the
        // live slot set, then finalize() clears.
        this.write({ ...j, phase: "old_revoked" });
        return "converged";
      }
      // Header on new, both accepted, awaiting proof → safe in-flight steady state.
      this.write({ ...j, phase: "claude_updated" });
      return "converged";
    }

    throw new RotationRecoveryError(`unexpected active-slot count ${active.size}; manual review required`);
  }
}
