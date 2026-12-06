// Same-directory atomic write with owner + full
// path-component safety and durable, fail-safe rollback.
//
// `rename` is atomic only within one filesystem, so the temp file is created in
// the same parent directory as its target. Parent + target + every created path
// component under a trusted root must be a regular/dir, user-owned, non-symlink,
// and not group/world-writable. The prior file is backed up durably (own-copy,
// O_EXCL|O_NOFOLLOW, fsync) so a post-rename failure is restored by an atomic
// rename of the backup over the target; if restoration fails the backup is
// Retained and a typed RecoveryRequiredError (paths, no secret) is thrown — the
// last recoverable copy is never deleted. An originally-absent target rolls back
// to absent on post-rename failure.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

// Injectable uid seam for deterministic wrong-owner tests where CI cannot chown.
let _getuid: () => number = () => (typeof process.getuid === "function" ? process.getuid() : -1);
export function __setGetuidForTest(fn: (() => number) | null): void {
  _getuid = fn ?? (() => (typeof process.getuid === "function" ? process.getuid() : -1));
}

export class RecoveryRequiredError extends Error {
  constructor(message: string, readonly target: string, readonly backup: string) {
    super(message);
    this.name = "RecoveryRequiredError";
  }
}

/** The write committed, but a secret-bearing backup could not be removed. */
export class CleanupRequiredError extends Error {
  constructor(message: string, readonly target: string, readonly backup: string) {
    super(message);
    this.name = "CleanupRequiredError";
  }
}

function fsyncPathBestEffort(p: string): void {
  try {
    const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* best effort */
  }
}
function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* best effort */
  }
}

function lstatSafe(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

function assertOwned(st: fs.Stats, p: string): void {
  const uid = _getuid();
  if (uid >= 0 && st.uid !== uid) {
    throw new Error(`refusing: ${p} is not owned by the current user (uid ${st.uid} != ${uid})`);
  }
}

/** Parent must be a real, user-owned dir that is not group/world-writable. */
export function assertSafeParent(dir: string): void {
  const st = lstatSafe(dir);
  if (!st) throw new Error(`parent directory does not exist: ${dir}`);
  if (st.isSymbolicLink()) throw new Error(`refusing symlinked parent directory: ${dir}`);
  if (!st.isDirectory()) throw new Error(`parent is not a directory: ${dir}`);
  if ((st.mode & 0o777) & 0o022) throw new Error(`refusing group/world-writable parent (mode ${(st.mode & 0o777).toString(8)}): ${dir}`);
  assertOwned(st, dir);
}

export interface SafeTargetOpts {
  requireOwner?: boolean; // default true
  requireExistingMode?: number; // if set, an existing target must have exactly this mode
}

/** Target must be absent or a regular, user-owned file (optionally exact-mode). */
export function assertSafeTarget(target: string, opts: SafeTargetOpts = {}): void {
  const st = lstatSafe(target);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) throw new Error(`refusing unsafe target (symlink or non-regular file): ${target}`);
  if (opts.requireOwner !== false) assertOwned(st, target);
  if (opts.requireExistingMode !== undefined && (st.mode & 0o777) !== opts.requireExistingMode) {
    throw new Error(`refusing target with unexpected mode ${(st.mode & 0o777).toString(8)} (want ${opts.requireExistingMode.toString(8)}): ${target}`);
  }
}

/**
 * Create `dir` under `trustedRoot`, validating every component from the root
 * down: no symlink/non-dir intermediate is followed; each existing component
 * must be user-owned. `dir` must be within `trustedRoot`.
 */
export function ensureSafeDir(dir: string, trustedRoot: string, mode = 0o700): void {
  const d = path.resolve(dir);
  const root = path.resolve(trustedRoot);
  if (d.includes("~") || root.includes("~")) throw new Error("paths must be absolute (no ~)");
  if (d !== root && !d.startsWith(root + path.sep)) throw new Error(`dir escapes trusted root: ${d} !< ${root}`);

  const rootSt = lstatSafe(root);
  if (!rootSt) throw new Error(`trusted root does not exist: ${root}`);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) throw new Error(`unsafe trusted root: ${root}`);
  assertOwned(rootSt, root);

  const rel = d === root ? "" : path.relative(root, d);
  let cur = root;
  for (const part of rel ? rel.split(path.sep) : []) {
    cur = path.join(cur, part);
    const st = lstatSafe(cur);
    if (st) {
      if (st.isSymbolicLink()) throw new Error(`refusing symlinked path component: ${cur}`);
      if (!st.isDirectory()) throw new Error(`path component is not a directory: ${cur}`);
      if ((st.mode & 0o777) & 0o022) throw new Error(`refusing group/world-writable intermediate directory (mode ${(st.mode & 0o777).toString(8)}): ${cur}`);
      assertOwned(st, cur);
    } else {
      fs.mkdirSync(cur, { mode });
      fs.chmodSync(cur, mode);
    }
  }
}

/**
 * Read-only containment check: `target` must sit under `trustedRoot` with no
 * symlinked component anywhere on the path. Walk every component from the root
 * down; each existing intermediate must be a real, user-owned directory that is
 * not group/world-writable; a symlink anywhere on the path (intermediate or
 * final) is refused. `trustedRoot` itself must be a real, owned directory.
 * Returns the final component's lstat, or null if the final component is absent
 * (a missing intermediate is an error). Never creates or follows anything.
 */
export function assertContainedNoFollow(target: string, trustedRoot: string): fs.Stats | null {
  const t = path.resolve(target);
  const root = path.resolve(trustedRoot);
  if (t.includes("~") || root.includes("~")) throw new Error("paths must be absolute (no ~)");
  if (t !== root && !t.startsWith(root + path.sep)) throw new Error(`path escapes trusted root: ${t} !< ${root}`);

  const rootSt = lstatSafe(root);
  if (!rootSt) throw new Error(`trusted root does not exist: ${root}`);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) throw new Error(`unsafe trusted root: ${root}`);
  assertOwned(rootSt, root);
  if (t === root) return rootSt;

  const parts = path.relative(root, t).split(path.sep);
  let cur = root;
  let last: fs.Stats | null = rootSt;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = lstatSafe(cur);
    const isLast = i === parts.length - 1;
    if (!st) {
      if (!isLast) throw new Error(`path component is missing: ${cur}`);
      return null;
    }
    if (st.isSymbolicLink()) throw new Error(`refusing symlinked path component: ${cur}`);
    if (!isLast) {
      if (!st.isDirectory()) throw new Error(`path component is not a directory: ${cur}`);
      if ((st.mode & 0o777) & 0o022) throw new Error(`refusing group/world-writable intermediate directory (mode ${(st.mode & 0o777).toString(8)}): ${cur}`);
      assertOwned(st, cur);
    }
    last = st;
  }
  return last;
}

export interface AtomicWriteOptions extends SafeTargetOpts {
  mode?: number; // default 0o600
  fsyncParent?: boolean; // default true
  // When set, the target must sit under this trusted root with no symlinked
  // component — validated up front and rechecked immediately before rename, so a
  // write can never traverse a swapped-in symlinked root/intermediate.
  trustedRoot?: string;
  // test-only fault-injection seams
  __beforeBackup?: () => void;
  __beforeRename?: () => void;
  __afterRename?: () => void;
  __failTempWrite?: boolean;
  __failTempCleanup?: boolean;
  __failBackupFsync?: boolean;
  __failBackupScratchCleanup?: boolean;
  __failRestore?: boolean;
  __failBackupCleanup?: boolean;
}

function writeAll(fd: number, buf: Buffer): void {
  let w = 0;
  while (w < buf.length) w += fs.writeSync(fd, buf, w, buf.length - w);
}

export function safeWriteFileAtomic(target: string, data: string | Buffer, opts: AtomicWriteOptions = {}): void {
  if (!path.isAbsolute(target) || target.includes("~")) throw new Error(`target must be an absolute path: ${target}`);
  const mode = opts.mode ?? 0o600;
  const dir = path.dirname(target);
  const base = path.basename(target);
  assertSafeParent(dir);
  assertSafeTarget(target, opts);
  if (opts.trustedRoot) assertContainedNoFollow(target, opts.trustedRoot); // full no-follow chain up front
  const initialSt = lstatSafe(target);
  const targetExisted = initialSt != null;

  const rand = randomBytes(6).toString("hex");
  const tmp = path.join(dir, `.${base}.${rand}.tmp`);
  const bak = path.join(dir, `.${base}.${rand}.bak`);
  let tmpCreated = false; // O_EXCL succeeded — the secret-bearing scratch exists
  let bakCreated = false; // O_EXCL succeeded (file exists on disk)
  let backedUp = false; // backup fully written + fsynced
  let backupContent: Buffer | null = null; // bytes we backed up (for in-place drift check)
  let renamed = false;
  let committed = false;
  let srcId: { dev: number; ino: number } | null = null;

  try {
    // The temp is secret-bearing from the instant O_EXCL succeeds, so its
    // creation, write, and fsync all live inside the cleanup path — a write or
    // fsync failure must not escape with `.tmp` still on disk.
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
    tmpCreated = true;
    try {
      writeAll(fd, Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
      if (opts.__failTempWrite) throw new Error("injected temp write failure");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    opts.__beforeBackup?.();
    if (targetExisted) {
      // durable own-copy backup; capture identity and content of the file we back up.
      const sfd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let content: Buffer;
      let sst: fs.Stats;
      try {
        sst = fs.fstatSync(sfd);
        content = fs.readFileSync(sfd);
      } finally {
        fs.closeSync(sfd);
      }
      if (!sst.isFile()) throw new Error(`refusing: target is no longer a regular file: ${target}`);
      if (opts.requireOwner !== false) assertOwned(sst, target);
      if (opts.requireExistingMode !== undefined && (sst.mode & 0o777) !== opts.requireExistingMode) {
        throw new Error(`refusing: target mode changed to ${(sst.mode & 0o777).toString(8)}: ${target}`);
      }
      srcId = { dev: sst.dev, ino: sst.ino };
      backupContent = content;
      const bfd = fs.openSync(bak, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
      bakCreated = true; // from here the .bak is our state, cleaned on failure
      try {
        writeAll(bfd, content);
        if (opts.__failBackupFsync) throw new Error("injected backup fsync failure");
        fs.fsyncSync(bfd);
      } finally {
        fs.closeSync(bfd);
      }
      backedUp = true;
    }

    // (2) caller preflight first, then final identity/existence revalidation
    // immediately before rename (no drift window opened by the callback).
    opts.__beforeRename?.();
    assertSafeParent(dir);
    if (opts.trustedRoot) assertContainedNoFollow(target, opts.trustedRoot); // recheck the chain before rename
    const finalSt = lstatSafe(target);
    if (!targetExisted) {
      if (finalSt) throw new Error(`refusing: a file appeared at the target between checks: ${target}`);
    } else {
      if (!finalSt || finalSt.isSymbolicLink() || !finalSt.isFile()) throw new Error(`refusing: target was removed/replaced before rename: ${target}`);
      if (opts.requireOwner !== false) assertOwned(finalSt, target);
      if (opts.requireExistingMode !== undefined && (finalSt.mode & 0o777) !== opts.requireExistingMode) {
        throw new Error(`refusing: target mode changed before rename: ${target}`);
      }
      if (srcId && (finalSt.dev !== srcId.dev || finalSt.ino !== srcId.ino)) {
        throw new Error(`refusing: target identity changed (replaced) between backup and rename: ${target}`);
      }
      // An in-place edit can keep dev/ino but change bytes after the
      // backup was taken. Re-open no-follow and compare content to the backed-up
      // bytes; refuse rather than overwrite a concurrent user edit.
      if (backupContent) {
        const cfd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        let cur: Buffer;
        try {
          cur = fs.readFileSync(cfd);
        } finally {
          fs.closeSync(cfd);
        }
        if (!cur.equals(backupContent)) {
          throw new Error(`refusing: target content changed in place between backup and rename: ${target}`);
        }
      }
    }

    fs.renameSync(tmp, target); // consumes tmp on success
    renamed = true;
    fsyncPathBestEffort(target);
    if (opts.fsyncParent !== false) fsyncDirBestEffort(dir);
    opts.__afterRename?.();
    committed = true;
  } catch (err) {
    // exact-name scratch cleanup (never a glob). Track whether secret-bearing
    // scratch survives so a failed cleanup becomes an explicit, named error.
    let tmpLeft = false;
    if (tmpCreated && !renamed) {
      try {
        if (!opts.__failTempCleanup && lstatSafe(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* fall through to the absence check */
      }
      if (lstatSafe(tmp)) tmpLeft = true;
    }
    let bakLeft = false;
    if (renamed) {
      if (backedUp) {
        // restore the original by atomically renaming the backup over the target.
        // The backup already has `mode`, so no fallible post-restore chmod.
        try {
          if (opts.__failRestore) throw new Error("injected restore failure");
          fs.renameSync(bak, target); // consumes bak
          fsyncPathBestEffort(target);
          if (opts.fsyncParent !== false) fsyncDirBestEffort(dir);
        } catch {
          // rename did not consume bak → the last recoverable copy is retained
          throw new RecoveryRequiredError(`restore failed after post-rename failure; original preserved as backup`, target, bak);
        }
      } else {
        // originally-absent target → roll back to absent
        try {
          fs.unlinkSync(target);
        } catch {
          throw new RecoveryRequiredError(`could not roll back newly written file to absent`, target, "");
        }
      }
    } else if (bakCreated) {
      // pre-rename failure (incl. partial backup): target unchanged; remove our
      // secret-bearing .bak and confirm it is gone (no silent leak).
      try {
        if (!opts.__failBackupScratchCleanup && lstatSafe(bak)) fs.unlinkSync(bak);
      } catch {
        /* fall through to the absence check */
      }
      if (lstatSafe(bak)) bakLeft = true;
    }
    if (tmpLeft || bakLeft) {
      throw new CleanupRequiredError(`secret-bearing scratch not removed after a failed write`, target, tmpLeft ? tmp : bak);
    }
    throw err;
  }

  // committed successfully — remove the secret-bearing backup and verify absence.
  // (Outside the try/catch so a cleanup problem never triggers a restore.)
  if (committed && backedUp) {
    try {
      if (!opts.__failBackupCleanup) fs.unlinkSync(bak);
    } catch {
      /* fall through to the absence check */
    }
    if (lstatSafe(bak)) {
      throw new CleanupRequiredError(`secret-bearing backup not removed after commit`, target, bak);
    }
  }
}
