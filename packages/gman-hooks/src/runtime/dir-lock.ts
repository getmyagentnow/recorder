// Cross-process lock on `<target>.lock`, a directory created with mkdir (atomic). A holder refreshes the
// directory's mtime while it holds the lock; a lock not refreshed for staleMs is abandoned and may be removed, through
// reclaimAbandoned so that two processes can never both remove and retake it.
//
// Same lock path and staleness rule as proper-lockfile, which this replaces, so a recorder mid-upgrade and the new
// version see each other's locks. The holder's token lives in <lock>/owner.
import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { clearReclaimKeys, reclaimAbandoned } from "./lock-reclaim";

const OWNER_FILE = "owner";

export interface DirLockOptions {
  /** A lock whose mtime is older than this is abandoned. */
  staleMs: number;
  /** How long to keep trying while someone else holds it. 0 = one attempt. */
  waitMs: number;
  /** How often a holder refreshes the mtime. Default staleMs / 3. */
  refreshMs?: number;
  /** Called if, while held, the lock is found removed or replaced (the holder was judged abandoned). */
  onCompromised?: () => void;
  now?: () => number;
}

export type ReleaseDirLock = () => Promise<void>;

export function dirLockPath(target: string): string {
  return `${target}.lock`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Acquire the lock, or resolve null if it's still held after waitMs. Filesystem errors other than contention throw. */
export async function acquireDirLock(target: string, opts: DirLockOptions): Promise<ReleaseDirLock | null> {
  const now = opts.now ?? Date.now;
  const lockPath = dirLockPath(target);
  const deadline = now() + opts.waitMs;
  const abandoned = (st: fs.Stats) => now() - st.mtimeMs > opts.staleMs;
  let delay = 3;
  for (;;) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      return hold(lockPath, opts);
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(lockPath);
    } catch (e: any) {
      if (e?.code === "ENOENT") continue; // released meanwhile
      throw e;
    }
    if (abandoned(st)) {
      const r = reclaimAbandoned(lockPath, st, abandoned, { keyStaleMs: opts.staleMs, now });
      if (r !== "busy") continue;
    }
    if (now() >= deadline) return null;
    await sleep(delay);
    delay = Math.min(30, Math.ceil(delay * 1.15));
  }
}

/** True if the lock exists and isn't abandoned. */
export function isDirLockHeld(target: string, staleMs: number, now: () => number = Date.now): boolean {
  try {
    return now() - fs.lstatSync(dirLockPath(target)).mtimeMs <= staleMs;
  } catch (e: any) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
}

function hold(lockPath: string, opts: DirLockOptions): ReleaseDirLock {
  // Ownership is a token inside the lock, not the directory's inode: Linux hands a directory created right after a
  // removal the same inode number, so an inode check can't tell our lock from its replacement. A non-empty lock also
  // can't be removed by a plain rmdir from a previous version's reclaim.
  const token = randomBytes(12).toString("hex");
  const ownerFile = path.join(lockPath, OWNER_FILE);
  try {
    const fd = fs.openSync(ownerFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, token);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    fs.rmSync(lockPath, { recursive: true, force: true }); // just created by us; don't leave it to go stale
    throw e;
  }
  clearReclaimKeys(lockPath);
  const ours = () => {
    try {
      return fs.readFileSync(ownerFile, "utf8") === token;
    } catch {
      return false;
    }
  };
  let compromised = false;
  const refreshMs = opts.refreshMs ?? Math.floor(opts.staleMs / 3);
  const timer =
    refreshMs > 0
      ? setInterval(() => {
          if (compromised) return;
          if (!ours()) {
            compromised = true;
            clearInterval(timer);
            opts.onCompromised?.();
            return;
          }
          try {
            const t = new Date();
            fs.utimesSync(lockPath, t, t);
          } catch {
            /* next tick retries */
          }
        }, refreshMs)
      : undefined;
  timer?.unref();
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    if (timer) clearInterval(timer);
    if (ours()) fs.rmSync(lockPath, { recursive: true, force: true });
  };
}
