// managed-runtime install/uninstall. Composes the
// approved primitives under the single-writer lock (at <GMAN_HOME>/.writer-lock,
// outside every removable boundary).
//
// install is a durable transaction bound to this attempt + artifact. The journal
// records an attempt nonce, target version, expected digest, the prior current
// version+digest, the prior runtime/manifest presence and their backup digests,
// and a durable phase (preparing → committed → finalizing). Recovery rolls
// forward only for a proven attempt-created commit (active matches the target and
// is not merely the prior artifact); otherwise it restores the exact pre-attempt
// state — prior runtime + manifest (verified against their recorded digests) and
// the prior pointer (verified against its recorded digest) — and removes only an
// attempt-created candidate version. Journal-supplied version names are validated
// canonically and required to be a direct versions/<version> child before any
// deletion. Terminal cleanup removes backups first, then clears the journal last
// with a mandatory state-dir fsync, so recovery authority is never dropped early.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { withWriterLock } from "../runtime/lock.ts";
import { ensureLayout } from "../runtime/paths.ts";
import { resolveInterpreter, recordInterpreter, revalidateInterpreter, type InterpreterRecord } from "../runtime/node-interpreter.ts";
import { promote, currentTarget, currentLauncher, swapCurrent, computeDirChecksum, assertVersionName, type PromoteResult } from "./promote.ts";
import { readManifest, writeManifest, removalBoundary, purgeBoundary, rawContentBoundary, type Manifest } from "../runtime/manifest.ts";
import { beginIdentityPurge, completeIdentityPurge, recoverIdentityPair } from "../health/identity.ts";
import { safeWriteFileAtomic, assertContainedNoFollow } from "../settings/atomic-write.ts";
import { readOwnedFile, readOwnedFileIfExists } from "../runtime/secure-io.ts";
import type { GmanLayout } from "../runtime/paths.ts";

export class InstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstallError";
  }
}
export class InstallVersionConflictError extends InstallError {}

/** Negative when a is older than b. Numeric x.y.z; a prerelease is older than its release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, ...pre] = v.split("-");
    return { nums: core.split(".").map((n) => Number(n) || 0), pre: pre.length > 0 };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
  return Number(y.pre) - Number(x.pre);
}
export class InstallRecoveryRequiredError extends InstallError {}

export interface InstallInput {
  L: GmanLayout;
  version: string;
  stagedDir: string;
  expectedChecksum: string;
  selfTest: (dir: string) => void; // mandatory isolated, non-mutating self-test
  /**
   * Replace an older active version. Only for releases that read the previous version's state as
   * it is, which all have so far; one that has to migrate state needs UpgradeOrchestrator.
   */
  allowUpgrade?: boolean;
  __afterCommitBeforeManifest?: () => void; // test seam
}
export interface InstallResult {
  versionDir: string;
  launcher: string;
  interpreter: InterpreterRecord;
  reused: boolean;
  /** The version this install replaced, when it was a different one. */
  upgradedFrom: string | null;
}

const SHA = /^sha256:[0-9a-f]{64}$/;
const fingerprint = (b: Buffer): string => "sha256:" + createHash("sha256").update(b).digest("hex");
const runtimeBak = (L: GmanLayout) => path.join(L.stateDir, ".install-runtime.bak");
const manifestBak = (L: GmanLayout) => path.join(L.stateDir, ".install-manifest.bak");

type Active = { version: string; digest: string } | null | "corrupt";
function activeArtifact(L: GmanLayout): Active {
  if (!safeLstat(L.currentLink)) return null;
  try {
    const t = currentTarget(L);
    currentLauncher(L);
    return { version: path.basename(t!), digest: computeDirChecksum(t!) };
  } catch {
    return "corrupt";
  }
}
const isArtifact = (a: Active): a is { version: string; digest: string } => a != null && a !== "corrupt";

interface InstallJournal {
  attempt: string;
  version: string;
  expected_digest: string;
  prior_current_version: string | null;
  prior_current_digest: string | null;
  prior_runtime_present: boolean;
  prior_runtime_digest: string | null;
  prior_manifest_present: boolean;
  prior_manifest_digest: string | null;
  phase: "preparing" | "committed" | "finalizing";
  terminal_outcome?: "completed" | "rolled_back";
}

function readInstallJournal(L: GmanLayout): InstallJournal | null {
  const raw = readOwnedFileIfExists(L.installJournalPath, L.root, 0o600);
  if (raw == null) return null;
  let o: any;
  try {
    o = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new InstallError("install journal is not valid JSON");
  }
  if (!o || typeof o !== "object") throw new InstallError("install journal is malformed");
  if (typeof o.attempt !== "string" || !o.attempt) throw new InstallError("install journal attempt is invalid");
  assertVersionOrThrow(o.version, "version");
  if (!SHA.test(o.expected_digest)) throw new InstallError("install journal expected_digest is malformed");
  if (o.prior_current_version !== null) assertVersionOrThrow(o.prior_current_version, "prior_current_version");
  reqNullOrSha(o.prior_current_digest, "prior_current_digest");
  reqNullOrSha(o.prior_runtime_digest, "prior_runtime_digest");
  reqNullOrSha(o.prior_manifest_digest, "prior_manifest_digest");
  if (typeof o.prior_runtime_present !== "boolean" || typeof o.prior_manifest_present !== "boolean") throw new InstallError("install journal presence flags invalid");
  if (o.prior_runtime_present !== (o.prior_runtime_digest !== null)) throw new InstallError("install journal runtime presence/digest disagree");
  if (o.prior_manifest_present !== (o.prior_manifest_digest !== null)) throw new InstallError("install journal manifest presence/digest disagree");
  if (!["preparing", "committed", "finalizing"].includes(o.phase)) throw new InstallError("install journal phase invalid");
  // terminal_outcome is required exactly when phase=finalizing (never defaulted).
  if (o.phase === "finalizing") {
    if (o.terminal_outcome !== "completed" && o.terminal_outcome !== "rolled_back") throw new InstallError("finalizing journal requires a valid terminal_outcome");
  } else if (o.terminal_outcome !== undefined) {
    throw new InstallError("terminal_outcome is only valid with phase=finalizing");
  }
  return o as InstallJournal;
}
function assertVersionOrThrow(v: unknown, field: string): void {
  try {
    assertVersionName(v as string);
  } catch {
    throw new InstallError(`install journal ${field} is unsafe: ${String(v)}`);
  }
}
function reqNullOrSha(v: unknown, field: string): void {
  if (!(v === null || (typeof v === "string" && SHA.test(v)))) throw new InstallError(`install journal ${field} is malformed`);
}
function writeInstallJournal(L: GmanLayout, j: InstallJournal): void {
  safeWriteFileAtomic(L.installJournalPath, JSON.stringify(j, null, 2) + "\n", { mode: 0o600, trustedRoot: L.root });
}

function writeMergedManifest(L: GmanLayout, version: string): void {
  const prev = readManifest(L.manifestPath);
  const owned = new Set<string>(prev?.owned ?? []);
  owned.add("bin");
  owned.add("state");
  writeManifest(L.manifestPath, {
    manifest_version: 1,
    recorder_version: version,
    owned: [...owned] as Manifest["owned"],
    ...(prev?.settings ? { settings: prev.settings } : {}),
    ...(prev?.exclude ? { exclude: prev.exclude } : {}),
    // The enrolled projects and what init wrote to whose settings. Losing this between here and the
    // end of init would orphan the hooks, and the daemon would stop filtering by project.
    ...(prev?.init ? { init: prev.init } : {}),
  });
}

// ---- install ----

export async function installManagedRuntime(input: InstallInput): Promise<InstallResult> {
  ensureLayout(input.L.root);
  return withWriterLock(input.L.lockFile, () => installManagedRuntimeUnderLock(input));
}

/** The install transaction body. The caller must already hold the writer lock. */
export function installManagedRuntimeUnderLock(input: InstallInput): InstallResult {
  const { L, version, stagedDir, expectedChecksum, selfTest } = input;
  if (typeof selfTest !== "function") throw new InstallError("a self-test is mandatory for install");
  assertVersionName(version);
  if (!SHA.test(expectedChecksum)) throw new InstallError("expectedChecksum must be a sha256 digest");
  {
    if (readInstallJournal(L)) throw new InstallRecoveryRequiredError("an unfinished install exists; run recoverInstall first");
    const active = activeArtifact(L);
    if (active === "corrupt") throw new InstallError("the active managed runtime is corrupt; recover or uninstall before installing");
    const upgradedFrom = isArtifact(active) && active.version !== version ? active.version : null;
    if (upgradedFrom) {
      if (compareVersions(upgradedFrom, version) > 0) {
        throw new InstallVersionConflictError(`a newer recorder (${upgradedFrom}) is already installed, and this is ${version}; run \`npx -y @gman-ai/recorder@latest init\``);
      }
      if (!input.allowUpgrade) throw new InstallVersionConflictError(`recorder ${upgradedFrom} is installed; run \`npx -y @gman-ai/recorder@${version} init\` to update it to ${version}`);
    }

    // capture + fingerprint the exact pre-attempt state.
    const priorRuntime = readOwnedFileIfExists(L.runtimePath, L.root, 0o600);
    const prior_runtime_digest = priorRuntime ? fingerprint(priorRuntime) : null;
    if (priorRuntime) safeWriteFileAtomic(runtimeBak(L), priorRuntime, { mode: 0o600, trustedRoot: L.root });
    else removeVerified(runtimeBak(L));
    const priorManifest = readOwnedFileIfExists(L.manifestPath, L.root, 0o600);
    const prior_manifest_digest = priorManifest ? fingerprint(priorManifest) : null;
    if (priorManifest) safeWriteFileAtomic(manifestBak(L), priorManifest, { mode: 0o600, trustedRoot: L.root });
    else removeVerified(manifestBak(L));

    writeInstallJournal(L, {
      attempt: randomBytes(8).toString("hex"),
      version,
      expected_digest: expectedChecksum,
      prior_current_version: isArtifact(active) ? active.version : null,
      prior_current_digest: isArtifact(active) ? active.digest : null,
      prior_runtime_present: priorRuntime != null,
      prior_runtime_digest,
      prior_manifest_present: priorManifest != null,
      prior_manifest_digest,
      phase: "preparing",
    });

    const interpreter = resolveInterpreter();
    recordInterpreter(L.runtimePath, interpreter);
    const p: PromoteResult = promote({ layout: L, version, stagedDir, expectedChecksum, selfTest }); // self-test runs (fresh and reuse)
    const launcher = currentLauncher(L);
    revalidateInterpreter(L.runtimePath);

    writeInstallJournal(L, { ...readInstallJournal(L)!, phase: "committed" });
    input.__afterCommitBeforeManifest?.();
    writeMergedManifest(L, version);
    markFinalizing(L, "completed");
    finalizeCleanup(L);
    return { versionDir: p.versionDir, launcher, interpreter, reused: p.reused, upgradedFrom };
  }
}

// ---- recovery ----

export async function recoverInstall(L: GmanLayout): Promise<"idle" | "completed" | "rolled_back"> {
  ensureLayout(L.root);
  return withWriterLock(L.lockFile, () => recoverInstallUnderLock(L));
}

/** The recovery body. The caller must already hold the writer lock. */
export function recoverInstallUnderLock(L: GmanLayout): "idle" | "completed" | "rolled_back" {
  {
    const j = readInstallJournal(L);
    if (!j) return "idle";

    if (j.phase === "finalizing") {
      // Re-verify (and re-reconcile if drifted) the recorded terminal state
      // before dropping recovery authority — never trust the journal blindly.
      const outcome = j.terminal_outcome!; // schema guarantees present + valid
      if (outcome === "completed") reconcileForward(L, j);
      else reconcileRollback(L, j);
      finalizeCleanup(L);
      return outcome;
    }

    const active = activeArtifact(L);
    const targetMatches = isArtifact(active) && active.version === j.version && active.digest === j.expected_digest;
    const priorMatches = isArtifact(active) && active.version === j.prior_current_version && active.digest === j.prior_current_digest;

    // Roll forward only for a proven attempt-created commit: the committed phase,
    // or a preparing crash where the active artifact is the target and is not
    // merely the pre-existing prior artifact.
    const rollForward = j.phase === "committed" ? true : targetMatches && !priorMatches;

    if (rollForward) {
      if (active === "corrupt") throw new InstallError("active runtime is corrupt in a roll-forward state; manual review required");
      reconcileForward(L, j);
      markFinalizing(L, "completed");
      finalizeCleanup(L);
      return "completed";
    }

    if (active === "corrupt") throw new InstallError("active runtime is corrupt and the attempt is uncommitted; manual review required");
    reconcileRollback(L, j);
    markFinalizing(L, "rolled_back");
    finalizeCleanup(L);
    return "rolled_back";
  }
}

/** Verify the target artifact + interpreter, and always merge/reconcile the manifest to the target. */
function reconcileForward(L: GmanLayout, j: InstallJournal): void {
  const active = activeArtifact(L);
  if (!(isArtifact(active) && active.version === j.version && active.digest === j.expected_digest)) {
    throw new InstallError("forward reconcile: the active artifact does not match the target version/digest; manual review required (journal retained)");
  }
  revalidateInterpreter(L.runtimePath);
  writeMergedManifest(L, j.version); // always reconcile (merge owned bin+state, set recorder_version, preserve settings/exclude)
  const m = readManifest(L.manifestPath);
  if (!m || m.recorder_version !== j.version || !m.owned.includes("bin") || !m.owned.includes("state")) {
    throw new InstallError("forward reconcile: manifest not reconciled to the target; manual review required (journal retained)");
  }
}

/** Verify (and re-restore if drifted) the exact prior state: runtime + manifest + pointer. */
function reconcileRollback(L: GmanLayout, j: InstallJournal): void {
  if (isRollbackConsistent(L, j)) return;
  restorePriorState(L, j); // verifies backups against recorded digests (throws if a backup is gone/tampered)
  if (j.prior_current_version !== j.version) removeCandidateVersion(L, j.version); // only an attempt-created candidate
  reconcileCurrent(L, j); // verifies/restores the prior pointer
  if (!isRollbackConsistent(L, j)) throw new InstallError("rollback reconcile: could not restore the prior state; manual review required (journal retained)");
}

function isRollbackConsistent(L: GmanLayout, j: InstallJournal): boolean {
  // pointer
  if (j.prior_current_version === null) {
    if (safeLstat(L.currentLink)) return false;
  } else {
    const a = activeArtifact(L);
    if (!(isArtifact(a) && a.version === j.prior_current_version && a.digest === j.prior_current_digest)) return false;
  }
  // runtime + manifest match the prior fingerprints
  const rt = readOwnedFileIfExists(L.runtimePath, L.root, 0o600);
  if ((rt != null) !== j.prior_runtime_present) return false;
  if (rt && fingerprint(rt) !== j.prior_runtime_digest) return false;
  const mf = readOwnedFileIfExists(L.manifestPath, L.root, 0o600);
  if ((mf != null) !== j.prior_manifest_present) return false;
  if (mf && fingerprint(mf) !== j.prior_manifest_digest) return false;
  return true;
}

function markFinalizing(L: GmanLayout, outcome: "completed" | "rolled_back"): void {
  const j = readInstallJournal(L);
  if (j && j.phase !== "finalizing") writeInstallJournal(L, { ...j, phase: "finalizing", terminal_outcome: outcome });
}

/** Terminal cleanup: remove backups first, clear the journal last, mandatory state-dir fsync. */
function finalizeCleanup(L: GmanLayout): void {
  removeVerified(runtimeBak(L));
  removeVerified(manifestBak(L));
  removeVerified(L.installJournalPath);
  fsyncDirDurable(L.stateDir);
}

/** Restore prior runtime + manifest, each verified against its recorded backup digest. */
function restorePriorState(L: GmanLayout, j: InstallJournal): void {
  restoreBackup(L, L.runtimePath, runtimeBak(L), j.prior_runtime_present, j.prior_runtime_digest, "runtime");
  restoreBackup(L, L.manifestPath, manifestBak(L), j.prior_manifest_present, j.prior_manifest_digest, "manifest");
}
function restoreBackup(L: GmanLayout, target: string, bak: string, present: boolean, digest: string | null, label: string): void {
  if (!present) {
    removeVerified(target);
    return;
  }
  let b: Buffer;
  try {
    b = readOwnedFile(bak, L.root, 0o600);
  } catch (e: any) {
    throw new InstallError(`prior ${label} backup is unavailable; cannot re-restore — manual review required (journal retained): ${e?.message ?? e}`);
  }
  if (fingerprint(b) !== digest) throw new InstallError(`prior ${label} backup failed its integrity check; manual review required (journal retained)`);
  safeWriteFileAtomic(target, b, { mode: 0o600, trustedRoot: L.root });
}

/** Reconcile `current` to the recorded prior pointer (verified by digest), or refuse. */
function reconcileCurrent(L: GmanLayout, j: InstallJournal): void {
  if (j.prior_current_version === null) {
    if (safeLstat(L.currentLink)) removeVerified(L.currentLink); // fresh install → current must be absent
    return;
  }
  const active = activeArtifact(L);
  if (isArtifact(active) && active.version === j.prior_current_version && active.digest === j.prior_current_digest) return; // already correct

  // restore the prior pointer, but only to a prior version dir that still matches its recorded digest.
  assertVersionName(j.prior_current_version);
  const priorDir = path.resolve(L.versionsDir, j.prior_current_version);
  if (path.dirname(priorDir) !== path.resolve(L.versionsDir)) throw new InstallError("prior version is not a direct versions/<version> child; manual review required");
  if (!safeLstat(priorDir)) throw new InstallError(`cannot restore the prior pointer: version ${j.prior_current_version} is missing; manual review required (journal retained)`);
  if (computeDirChecksum(priorDir) !== j.prior_current_digest) throw new InstallError("prior version digest no longer matches; manual review required (journal retained)");
  swapCurrent(L, priorDir);
  const after = activeArtifact(L);
  if (!(isArtifact(after) && after.version === j.prior_current_version && after.digest === j.prior_current_digest)) {
    throw new InstallError("failed to restore the prior pointer; manual review required (journal retained)");
  }
}

function removeCandidateVersion(L: GmanLayout, version: string): void {
  assertVersionName(version);
  const candidate = path.resolve(L.versionsDir, version);
  if (path.dirname(candidate) !== path.resolve(L.versionsDir)) throw new InstallError(`candidate version is not a direct versions/<version> child: ${candidate}`);
  const cst = safeLstat(L.currentLink);
  if (cst && cst.isSymbolicLink() && path.resolve(L.binDir, fs.readlinkSync(L.currentLink)) === candidate) removeVerified(L.currentLink);
  if (safeLstat(candidate)) {
    try {
      assertContainedNoFollow(candidate, L.root);
    } catch (e: any) {
      throw new InstallError(`refusing to remove an unsafe candidate version: ${e?.message ?? e}`);
    }
    removeTreeVerified(candidate);
  }
}

// ---- uninstall ----

export interface UninstallInput {
  L: GmanLayout;
  purge?: boolean;
  /** Without purge, still remove the raw journal and raw store (stripped records and identity are kept). */
  dropRawContent?: boolean;
  __afterRemoveOwned?: () => void | Promise<void>;
}
export interface UninstallResult {
  removed: string[];
  purged: string[];
  preservedEvidence: string[];
}

export async function uninstallManagedRuntime(input: UninstallInput): Promise<UninstallResult> {
  return withWriterLock(input.L.lockFile, () => uninstallManagedRuntimeUnderLock(input));
}

/** The uninstall body. The caller must already hold the writer lock. */
export async function uninstallManagedRuntimeUnderLock(input: UninstallInput): Promise<UninstallResult> {
  const { L, purge } = input;
  {
    const m = readManifest(L.manifestPath);
    const removed: string[] = [];
    if (m) {
      for (const target of removalBoundary(m, L)) {
        removeTreeVerified(target);
        removed.push(target);
      }
    }
    await input.__afterRemoveOwned?.();
    const purged: string[] = [];
    if (purge) {
      // The identity pair (id + seq) must never be left half-removed —
      // durable purge intent first; recovery converges the pair from the
      // journal if this loop is interrupted at any boundary.
      recoverIdentityPair(L); // converge a prior interrupted attempt before starting a new one
      beginIdentityPurge(L);
      for (const ev of purgeBoundary(L)) {
        removeTreeVerified(ev);
        purged.push(ev);
      }
      completeIdentityPurge(L); // verifies both members are gone, then clears the journal
    }
    if (!purge && input.dropRawContent) {
      for (const ev of rawContentBoundary(L)) {
        if (!safeLstat(ev)) continue;
        removeTreeVerified(ev);
        purged.push(ev);
      }
    }
    const preservedEvidence = purge ? [] : [L.journalDir, L.outboxDir, L.rawDir].filter((p) => safeLstat(p) != null);
    return { removed, purged, preservedEvidence };
  }
}

// ---- helpers ----

function removeVerified(p: string): void {
  try {
    if (safeLstat(p)) fs.unlinkSync(p);
  } catch {
    /* verified below */
  }
  if (safeLstat(p)) throw new InstallError(`could not remove: ${p}`);
}
function removeTreeVerified(p: string): void {
  if (!safeLstat(p)) return;
  fs.rmSync(p, { recursive: true });
  if (safeLstat(p)) throw new Error(`managed path could not be removed: ${p}`);
}
function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}
function fsyncDirDurable(dir: string): void {
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch {
    throw new InstallError(`could not open ${dir} to fsync after clearing the install journal`);
  }
  try {
    fs.fsyncSync(fd);
  } catch {
    throw new InstallError(`state directory fsync failed; install-journal removal is not durable: ${dir}`);
  } finally {
    fs.closeSync(fd);
  }
}
