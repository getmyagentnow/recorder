// Managed-runtime atomic promotion.
//
// Flow: a self-contained build is staged under bin/staging/<ver>.<rand>/ →
// its sha256 is verified against the expected release checksum → an isolated,
// Non-mutating self-test runs against the staged tree → the checksum is verified
// Again (a self-test that mutated the artifact must never be installed) → the
// staging dir is atomically renamed to bin/versions/<ver>/ → the `current`
// symlink is swapped atomically (create current.<rand> → rename over current)
// to point at that version. The pointer swap is the commit point; an interruption
// before it leaves `current` on the prior version, and after it the new version
// is live.
//
// Every staging / version / current directory the runtime consumes must be an
// Owned, non-symlink directory contained under the managed tree — a symlinked or
// external directory (or a `current` that escapes GMAN_HOME/versions) is refused,
// so the pointer can never leave managed versions.
//
// Same version + same verified digest → idempotent reuse (no re-stage, only the
// pointer is reconciled). Same version + a different digest → integrity conflict:
// stop and never overwrite an existing versions/<ver>.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { assertContainedNoFollow } from "../settings/atomic-write.ts";
import type { GmanLayout } from "../runtime/paths.ts";

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntegrityError";
  }
}
export class IntegrityConflictError extends Error {
  constructor(message: string, readonly versionDir: string) {
    super(message);
    this.name = "IntegrityConflictError";
  }
}
export class SelfTestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SelfTestError";
  }
}
/** A commit-critical directory fsync failed; the change is applied but not flushed. */
export class DurabilityError extends Error {
  constructor(message: string, readonly dir: string, readonly op: string) {
    super(message);
    this.name = "DurabilityError";
  }
}

// Injectable directory-fsync seam (test-only) so a durability failure is provable.
let _fsyncDir: (dir: string, op: string) => void = (dir) => {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};
export function __setFsyncDirForTest(fn: ((dir: string, op: string) => void) | null): void {
  _fsyncDir = fn ?? ((dir) => {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  });
}

/** fsync a commit-critical directory; a failure is surfaced, never swallowed. */
function fsyncDir(dir: string, op: string): void {
  try {
    _fsyncDir(dir, op);
  } catch {
    throw new DurabilityError(`directory fsync failed after ${op}; the change is applied on disk but not flushed — re-run install to reconcile (idempotent): ${dir}`, dir, op);
  }
}

/**
 * Deterministic content checksum of a directory tree: sha256 over each regular
 * file's POSIX-relative path, mode bit (exec or not), and bytes, in sorted path
 * order. Symlinks inside a staged artifact are rejected (a self-contained build
 * has none) so the digest cannot be subverted by a link.
 */
export function computeDirChecksum(dir: string): string {
  const h = createHash("sha256");
  for (const rel of listFilesSorted(dir)) {
    const abs = path.join(dir, rel);
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) throw new IntegrityError(`refusing symlink inside a staged artifact: ${rel}`);
    if (!st.isFile()) continue;
    const exec = st.mode & 0o100 ? "1" : "0";
    h.update(rel.split(path.sep).join("/"), "utf8");
    h.update("\0", "utf8");
    h.update(exec, "utf8");
    h.update("\0", "utf8");
    const bytes = fs.readFileSync(abs);
    h.update(lengthPrefix(bytes.length));
    h.update(bytes);
  }
  return "sha256:" + h.digest("hex");
}

export interface PromoteInput {
  layout: GmanLayout;
  version: string; // e.g. "0.1.0"
  stagedDir: string; // absolute path under bin/staging that we may consume (rename)
  expectedChecksum: string; // pinned release digest (sha256:...)
  /** Isolated, non-mutating check of the staged tree; throws on failure. */
  selfTest?: (stagedDir: string) => void;
}

export interface PromoteResult {
  versionDir: string;
  currentTarget: string;
  reused: boolean; // true → the version was already present with a matching digest
  promoted: boolean; // true → a fresh staging dir was promoted this call
}

/** Promote a staged build to `versions/<ver>` and commit it via the `current` pointer. */
export function promote(input: PromoteInput): PromoteResult {
  const { layout: L, version, stagedDir, expectedChecksum, selfTest } = input;
  assertVersion(version);
  const versionDir = path.join(L.versionsDir, version);

  // Staged dir must be an owned, non-symlink directory reachable with no
  // symlinked component from the managed root, under staging/.
  assertManagedDir(stagedDir, L, L.stagingDir, "staged dir");

  // (1) verify the staged artifact before touching versions/.
  const stagedSum = computeDirChecksum(stagedDir);
  if (stagedSum !== expectedChecksum) {
    throw new IntegrityError(`staged artifact checksum mismatch (expected ${expectedChecksum}, got ${stagedSum})`);
  }

  // (2) isolated, non-mutating self-test on the staged tree — for both fresh
  //     promotion and verified reuse, then re-verify the checksum (a self-test
  //     that mutated the artifact must never be installed).
  if (selfTest) {
    try {
      selfTest(stagedDir);
    } catch (e: any) {
      throw new SelfTestError(`staged self-test failed: ${e?.message ?? e}`);
    }
    const postSum = computeDirChecksum(stagedDir);
    if (postSum !== expectedChecksum) {
      throw new IntegrityError(`staged artifact changed during self-test (expected ${expectedChecksum}, got ${postSum}); refusing to promote`);
    }
  }

  // (3) an existing versions/<ver> decides idempotent-reuse vs integrity-conflict.
  //     Existence is checked no-follow; a symlinked/non-dir version is refused
  //     (it can never masquerade as a verified reuse).
  const vst = safeLlstat(versionDir);
  if (vst) {
    if (vst.isSymbolicLink() || !vst.isDirectory()) {
      throw new IntegrityConflictError(`versions/${version} is not a managed directory (symlink or non-directory); refusing`, versionDir);
    }
    assertManagedDir(versionDir, L, L.versionsDir, `versions/${version}`);
    const existingSum = computeDirChecksum(versionDir);
    if (existingSum === expectedChecksum) {
      swapCurrent(L, versionDir); // reconcile the pointer; never re-stage
      return { versionDir, currentTarget: currentTarget(L)!, reused: true, promoted: false };
    }
    throw new IntegrityConflictError(`versions/${version} exists with a different digest; refusing to overwrite`, versionDir);
  }

  // (4) atomic promote: rename staging → versions/<ver> (same filesystem, same bin/).
  fs.renameSync(stagedDir, versionDir);
  fsyncDir(L.versionsDir, "promote:versions");

  // (5) commit point: atomic `current` symlink swap.
  swapCurrent(L, versionDir);
  return { versionDir, currentTarget: currentTarget(L)!, reused: false, promoted: true };
}

/** Atomically point `current` at `versionDir` (create current.<rand> → rename over current). */
export function swapCurrent(L: GmanLayout, versionDir: string): void {
  assertManagedDir(versionDir, L, L.versionsDir, "version dir");
  const cst = safeLlstat(L.currentLink);
  if (cst && !cst.isSymbolicLink()) {
    throw new IntegrityError(`current exists and is not a symlink; refusing to replace: ${L.currentLink}`);
  }
  const tmp = path.join(L.binDir, `current.${randomBytes(6).toString("hex")}`);
  const rel = path.relative(L.binDir, versionDir); // relative link keeps the tree relocatable
  fs.symlinkSync(rel, tmp);
  try {
    fs.renameSync(tmp, L.currentLink); // atomic replace
  } catch (e) {
    try {
      if (safeLlstat(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
  fsyncDir(L.binDir, "swapCurrent:bin");
}

/** Absolute path the `current` pointer resolves to (fully validated), or null. */
export function currentTarget(L: GmanLayout): string | null {
  const st = safeLlstat(L.currentLink);
  if (!st) return null;
  if (!st.isSymbolicLink()) throw new IntegrityError(`current is not a symlink: ${L.currentLink}`);
  const dest = path.resolve(L.binDir, fs.readlinkSync(L.currentLink));
  const vroot = path.resolve(L.versionsDir);
  if (dest !== vroot && !dest.startsWith(vroot + path.sep)) {
    throw new IntegrityError(`current escapes managed versions (${vroot}): ${dest}`);
  }
  // The resolved version directory must itself be reachable with no symlinked
  // component (a symlinked versions/<ver> pointing outside is refused here) and
  // must be a direct versions/<version> child (no nested/noncanonical target).
  assertManagedDir(dest, L, L.versionsDir, "current target");
  if (path.dirname(dest) !== path.resolve(L.versionsDir)) {
    throw new IntegrityError(`current must point directly at a versions/<version> directory: ${dest}`);
  }
  return dest;
}

/**
 * The stable launcher path (through the `current` symlink) for the hook command —
 * version-independent, so an upgrade never rewrites the installed hooks. Validate
 * it resolves via currentLauncher() before use.
 */
export function stableLauncherPath(L: GmanLayout): string {
  return path.join(L.currentLink, "bin", "gman");
}

/** Validate a version directory: a direct, owned, non-symlink versions/<version> child. */
export function assertVersionDir(L: GmanLayout, versionDir: string): void {
  assertManagedDir(versionDir, L, L.versionsDir, "version dir");
  if (path.dirname(path.resolve(versionDir)) !== path.resolve(L.versionsDir)) {
    throw new IntegrityError(`not a direct versions/<version> child: ${versionDir}`);
  }
}

/**
 * Absolute path to the invoked launcher for the active version, fully validated:
 * `current` is resolved and validated (via currentTarget), then `bin/gman` under
 * it is re-derived and required to be an owned, non-symlink, regular executable
 * reachable with no symlinked component. A tampered pointer or launcher is
 * refused here, not followed.
 */
export function currentLauncher(L: GmanLayout): string {
  const versionDir = currentTarget(L);
  if (!versionDir) throw new IntegrityError(`current pointer is not set: ${L.currentLink}`);
  const launcher = path.join(versionDir, "bin", "gman");
  let st: fs.Stats | null;
  try {
    st = assertContainedNoFollow(launcher, L.root);
  } catch (e: any) {
    throw new IntegrityError(`launcher: ${e?.message ?? e}`);
  }
  if (!st) throw new IntegrityError(`launcher is missing: ${launcher}`);
  if (st.isSymbolicLink()) throw new IntegrityError(`launcher is a symlink; refusing: ${launcher}`);
  if (!st.isFile()) throw new IntegrityError(`launcher is not a regular file: ${launcher}`);
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  if (uid >= 0 && st.uid !== uid) throw new IntegrityError(`launcher is not owned by the current user: ${launcher}`);
  if (!(st.mode & 0o111)) throw new IntegrityError(`launcher is not executable: ${launcher}`);
  return launcher;
}

/** Canonical version-name validation: no path separators, no `..`, no `~`. */
export function assertVersionName(version: string): void {
  if (typeof version !== "string" || !version || /[\/\\]/.test(version) || version.split(/[\\/]/).includes("..") || version.includes("~")) {
    throw new Error(`unsafe version string: ${version}`);
  }
}
function assertVersion(version: string): void {
  assertVersionName(version);
}

/**
 * A directory the runtime consumes must live under `requiredParent`, and be an
 * owned, non-symlink directory reachable from the managed root (`L.root`) with no
 * symlinked component on the way — an intermediate symlink can no longer bridge
 * an external directory into the managed tree.
 */
function assertManagedDir(dir: string, L: GmanLayout, requiredParent: string, label: string): void {
  const d = path.resolve(dir);
  const parent = path.resolve(requiredParent);
  if (d === parent) throw new IntegrityError(`${label} must be within ${parent}, not the parent itself`);
  if (!d.startsWith(parent + path.sep)) throw new IntegrityError(`${label} is outside ${parent}: ${d}`);
  let st: fs.Stats | null;
  try {
    st = assertContainedNoFollow(d, L.root); // full no-follow component walk
  } catch (e: any) {
    throw new IntegrityError(`${label}: ${e?.message ?? e}`);
  }
  if (!st) throw new IntegrityError(`${label} does not exist: ${d}`);
  if (st.isSymbolicLink()) throw new IntegrityError(`${label} is a symlink; refusing: ${d}`);
  if (!st.isDirectory()) throw new IntegrityError(`${label} is not a directory: ${d}`);
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  if (uid >= 0 && st.uid !== uid) throw new IntegrityError(`${label} is not owned by the current user: ${d}`);
  if ((st.mode & 0o777) & 0o022) throw new IntegrityError(`${label} is group/world-writable: ${d}`);
}

function listFilesSorted(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(dir, rel);
    for (const name of fs.readdirSync(abs).sort()) {
      const childRel = rel ? path.join(rel, name) : name;
      const st = fs.lstatSync(path.join(dir, childRel));
      if (st.isDirectory()) walk(childRel);
      else out.push(childRel);
    }
  };
  walk("");
  return out.sort();
}

function lengthPrefix(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

function safeLlstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p); // no-follow: inspect the link itself
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}
