// Shared reader/remover for owner-only state
// files (credentials, consent, delivery config). Every sensitive access first
// walks the whole path from the trusted root with no symlinked component, then
// validates a regular, current-user-owned file with the exact expected mode
// before returning bytes or removing it.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertContainedNoFollow } from "../settings/atomic-write.ts";

// Injectable uid seam for deterministic wrong-owner tests where CI cannot chown.
let _getuid: () => number = () => (typeof process.getuid === "function" ? process.getuid() : -1);
export function __setGetuidForTest(fn: (() => number) | null): void {
  _getuid = fn ?? (() => (typeof process.getuid === "function" ? process.getuid() : -1));
}

/** A sensitive file was removed but its parent could not be durably synced. */
export class DurabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DurabilityError";
  }
}

export function lstatSafe(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

function assertOwnedRegularMode(fd: number, p: string, expectMode: number): void {
  const st = fs.fstatSync(fd);
  if (!st.isFile()) throw new Error(`not a regular file: ${p}`);
  const uid = _getuid();
  if (uid >= 0 && st.uid !== uid) throw new Error(`not owned by the current user: ${p}`);
  if ((st.mode & 0o777) !== expectMode) throw new Error(`unexpected mode ${(st.mode & 0o777).toString(8)} (want ${expectMode.toString(8)}): ${p}`);
}

function fsyncParentDurable(p: string, fail?: boolean): void {
  let fd: number;
  try {
    fd = fs.openSync(path.dirname(p), "r");
  } catch {
    throw new DurabilityError(`could not open parent to fsync after removing ${p}`);
  }
  try {
    if (fail) throw new Error("injected parent fsync failure");
    fs.fsyncSync(fd);
  } catch {
    throw new DurabilityError(`parent directory fsync failed after removing ${p}; removal not durable`);
  } finally {
    fs.closeSync(fd);
  }
}

/** Open + read a validated file given its already-verified final lstat. */
function readValidated(p: string, expectMode: number): Buffer {
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    if (e && e.code === "ELOOP") throw new Error(`refusing symlinked file: ${p}`);
    throw new Error(`file unreadable (${e?.code ?? "?"}): ${p}`);
  }
  try {
    assertOwnedRegularMode(fd, p, expectMode);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Read a sensitive file: walk every path component from `trustedRoot` with no
 * symlinked component (an intermediate `state/` symlink is refused, not
 * followed), then validate a regular, current-user-owned file at the exact mode.
 */
export function readOwnedFile(p: string, trustedRoot: string, expectMode = 0o600): Buffer {
  try {
    assertContainedNoFollow(p, trustedRoot);
  } catch (e: any) {
    throw new Error(`unsafe sensitive path: ${e?.message ?? e}`);
  }
  return readValidated(p, expectMode);
}

/**
 * Read-if-exists with a trusted root: "absent" is returned only after validating
 * the root and every existing intermediate component (no symlinked component).
 * A replaced/symlinked root therefore raises rather than silently reporting the
 * file as absent.
 */
export function readOwnedFileIfExists(p: string, trustedRoot: string, expectMode = 0o600): Buffer | null {
  // A genuinely-absent root is "nothing configured" (null); a present-but-unsafe
  // root (e.g. a symlink) is still refused by the component walk below.
  if (!lstatSafe(trustedRoot)) return null;
  let finalStat: fs.Stats | null;
  try {
    finalStat = assertContainedNoFollow(p, trustedRoot);
  } catch (e: any) {
    throw new Error(`unsafe sensitive path: ${e?.message ?? e}`);
  }
  if (!finalStat) return null; // safely absent — root + components validated
  return readValidated(p, expectMode);
}

/** No-follow, owner-checked raw read (any mode) for backups. Absent → null; symlink → refuse. */
export function readOwnedRawIfExists(p: string, expectMode?: number): { bytes: Buffer; mode: number } | null {
  if (!lstatSafe(p)) return null;
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    if (e && e.code === "ELOOP") throw new Error(`refusing symlinked file: ${p}`);
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`not a regular file: ${p}`);
    const uid = _getuid();
    if (uid >= 0 && st.uid !== uid) throw new Error(`not owned by the current user: ${p}`);
    // Sensitive targets: the mode gate runs before any bytes are consumed.
    if (expectMode !== undefined && (st.mode & 0o777) !== expectMode) {
      throw new Error(`unsafe mode ${(st.mode & 0o777).toString(8)} (want ${expectMode.toString(8)}): ${p}`);
    }
    return { bytes: fs.readFileSync(fd), mode: st.mode & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

export interface RemoveOptions {
  __beforeUnlink?: () => void; // test seam: simulate a concurrent swap after validation
  __failParentFsync?: boolean; // test seam: force a durability failure
}

/**
 * Remove a sensitive file only after validating it is an owned, regular,
 * exact-mode file reachable with no symlinked component. Between validation and
 * unlink it reasserts the same dev/inode (refusing a swapped-in file), then
 * proves absence and durably fsyncs the parent (a typed DurabilityError on
 * failure). Absent → false.
 */
export function removeOwnedFile(p: string, trustedRoot: string, expectMode = 0o600, opts: RemoveOptions = {}): boolean {
  if (!lstatSafe(trustedRoot)) return false; // genuinely-absent root → nothing to remove
  // Validate the trusted root + every existing component first; "absent" is only
  // accepted from the walk's validated null, never from an lstat that followed a
  // replaced/symlinked root.
  let finalStat: fs.Stats | null;
  try {
    finalStat = assertContainedNoFollow(p, trustedRoot); // refuses a symlinked component/final
  } catch (e: any) {
    throw new Error(`refusing to remove an unsafe sensitive path: ${e?.message ?? e}`);
  }
  if (!finalStat) return false; // safely absent — root + components validated
  // Identity is dev/inode plus ctime (nanosecond) plus a content fingerprint:
  // filesystems freely reuse a freed inode for an immediately-recreated file
  // (common on Linux), so inode equality alone cannot prove the validated file
  // is still the one at the path; ctime additionally moves on any metadata or
  // content change (chmod, recreate), so even a same-content replacement or a
  // mode-only drift is detected.
  let id: { dev: bigint; ino: bigint; ctimeNs: bigint; contentFp: string };
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    assertOwnedRegularMode(fd, p, expectMode);
    const st = fs.fstatSync(fd, { bigint: true });
    id = { dev: st.dev, ino: st.ino, ctimeNs: st.ctimeNs, contentFp: createHash("sha256").update(fs.readFileSync(fd)).digest("hex") };
  } finally {
    fs.closeSync(fd);
  }
  opts.__beforeUnlink?.();
  // identity guard: the pathname must still resolve to the same validated file.
  const now = lstatSafe(p);
  if (!now) return false; // vanished concurrently → nothing to remove
  if (now.isSymbolicLink()) throw new Error(`refusing to remove: target identity changed since validation (symlink): ${p}`);
  // Reopen and fully revalidate the descriptor we will act on: regular type,
  // current-user owner, exact mode (a chmodded target refuses), dev/inode and
  // ctime bound to the validated identity, and matching content.
  let rfd: number;
  try {
    rfd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return false; // vanished between the stat and the reopen → nothing to remove
  }
  try {
    assertOwnedRegularMode(rfd, p, expectMode); // type/owner/exact-mode re-enforced on the descriptor
    const rst = fs.fstatSync(rfd, { bigint: true });
    if (rst.dev !== id.dev || rst.ino !== id.ino || rst.ctimeNs !== id.ctimeNs) {
      throw new Error(`refusing to remove: target identity changed since validation: ${p}`);
    }
    const nowFp = createHash("sha256").update(fs.readFileSync(rfd)).digest("hex");
    if (nowFp !== id.contentFp) {
      throw new Error(`refusing to remove: target identity changed since validation (content differs): ${p}`);
    }
  } finally {
    fs.closeSync(rfd);
  }
  fs.unlinkSync(p);
  if (lstatSafe(p)) throw new Error(`sensitive file could not be removed: ${p}`);
  fsyncParentDurable(p, opts.__failParentFsync); // typed DurabilityError on failure
  return true;
}
