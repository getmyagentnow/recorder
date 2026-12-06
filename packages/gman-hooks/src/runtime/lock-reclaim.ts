// Removing an abandoned lock without letting two processes in.
//
// The classic race: A and B both find the same lock abandoned. A removes it and creates a fresh one. B, acting on
// its earlier look, removes A's fresh lock and creates its own. Both now hold the lock. proper-lockfile's stale
// reclaim and the old daemon singleton both had this race.
//
// Here the right to remove one particular abandoned lock is itself exclusive. A lock "generation" is its inode plus
// its mtime. To remove a generation, a process first creates `<lock>.reclaim-<inode>-<mtime>` with O_EXCL, then
// re-checks that the lock still is that generation and still abandoned, and only then removes it. A process that
// looked at an older generation can't remove a newer one: either it loses the O_EXCL race for that generation's key,
// or its re-check sees a different inode or mtime.
//
// A key whose owner died before finishing is taken over after keyStaleMs through `<key>.1`, `<key>.2`, ...
// Keys are cleared by whoever next acquires the lock: by then no earlier generation can match it.
import fs from "fs";
import path from "path";

export type ReclaimResult =
  | "removed" // this process removed the abandoned lock; try to acquire
  | "gone" // the lock disappeared meanwhile; try to acquire
  | "changed" // the lock is now a different generation or no longer abandoned; look again
  | "busy"; // another process is removing this generation; wait

const KEY_TAG = ".reclaim-";
const MAX_TAKEOVERS = 8;

export function lockGeneration(st: fs.Stats): string {
  return `${st.ino}-${Math.floor(st.mtimeMs)}`;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Remove `lockPath` if it is still the generation in `seen` and `stillAbandoned` agrees, holding that generation's
 * reclaim key while doing so. Synchronous, so nothing else in this process runs between the re-check and the removal.
 */
export function reclaimAbandoned(
  lockPath: string,
  seen: fs.Stats,
  stillAbandoned: (current: fs.Stats) => boolean,
  opts: { keyStaleMs: number; now?: () => number }
): ReclaimResult {
  const now = opts.now ?? Date.now;
  const key = `${lockPath}${KEY_TAG}${lockGeneration(seen)}`;
  for (let n = 0; n < MAX_TAKEOVERS; n++) {
    const name = n === 0 ? key : `${key}.${n}`;
    try {
      fs.closeSync(fs.openSync(name, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600));
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      const k = lstatOrNull(name);
      if (k && now() - k.mtimeMs > opts.keyStaleMs) continue; // its owner died mid-reclaim: take over with the next key
      return "busy";
    }
    const current = lstatOrNull(lockPath);
    if (!current) return "gone";
    if (lockGeneration(current) !== lockGeneration(seen) || !stillAbandoned(current)) return "changed";
    fs.rmSync(lockPath, { recursive: true, force: true });
    return "removed";
  }
  return "busy";
}

/** Delete reclaim keys of earlier generations. Call only while holding the lock. */
export function clearReclaimKeys(lockPath: string): void {
  const dir = path.dirname(lockPath);
  const prefix = path.basename(lockPath) + KEY_TAG;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.startsWith(prefix)) continue;
    try {
      fs.unlinkSync(path.join(dir, n));
    } catch {
      /* another holder cleared it */
    }
  }
}
