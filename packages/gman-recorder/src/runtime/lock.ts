// Single-writer lock. A cross-process mutex on
// `<GMAN_HOME>/bin/.lock` serializes install / upgrade / uninstall; a second
// writer either waits (bounded) or fails cleanly with a typed LockHeldError. The
// sentinel is a regular 0600 file we own; the sibling `.lock.lock` directory is
// the actual mutex (gman-hooks runtime/dir-lock.ts, which reclaims an abandoned
// one without letting two writers in).
import fs from "node:fs";
import { acquireDirLock, isDirLockHeld } from "../../../gman-hooks/src/runtime/dir-lock.ts";

const STALE_MS = 30_000;

/** Another writer already holds the managed-runtime lock. */
export class LockHeldError extends Error {
  constructor(readonly lockFile: string) {
    super(`another gman writer holds the managed-runtime lock: ${lockFile}`);
    this.name = "LockHeldError";
  }
}

export interface LockOptions {
  retries?: number; // seconds to wait for the lock (default 0 = fail fast)
  staleMs?: number; // treat a held lock older than this as abandoned (default 30s)
}

function ensureSentinel(lockFile: string): void {
  const st = safeLstat(lockFile);
  if (!st) {
    const fd = fs.openSync(lockFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    fs.closeSync(fd);
    return;
  }
  if (st.isSymbolicLink()) throw new Error(`refusing symlinked lock sentinel: ${lockFile}`);
  // Validate the existing sentinel through a no-follow FD: regular, owned, 0600.
  const fd = fs.openSync(lockFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) throw new Error(`lock sentinel is not a regular file: ${lockFile}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && fst.uid !== uid) throw new Error(`lock sentinel is not owned by the current user: ${lockFile}`);
    if ((fst.mode & 0o777) !== 0o600) throw new Error(`lock sentinel has unsafe mode ${(fst.mode & 0o777).toString(8)} (want 600): ${lockFile}`);
  } finally {
    fs.closeSync(fd);
  }
}

/** Run `fn` while holding the exclusive managed-runtime lock; always released. */
export async function withWriterLock<T>(lockFile: string, fn: () => Promise<T> | T, opts: LockOptions = {}): Promise<T> {
  ensureSentinel(lockFile);
  const release = await acquireDirLock(lockFile, { staleMs: opts.staleMs ?? STALE_MS, waitMs: (opts.retries ?? 0) * 1000 });
  if (!release) throw new LockHeldError(lockFile);
  try {
    return await fn();
  } finally {
    await release();
  }
}

/** True iff the managed-runtime lock is currently held (advisory check). */
export async function isLocked(lockFile: string): Promise<boolean> {
  if (!safeLstat(lockFile)) return false;
  return isDirLockHeld(lockFile, STALE_MS);
}

function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}
