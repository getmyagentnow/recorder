// Safe singleton daemon lifecycle. A start acquires an exclusive lock
// (O_EXCL) and writes a pidfile carrying {pid, token, startedMs}. `stop`
// validates the pidfile token and a fresh heartbeat before signalling, so a
// stale/reused/attacker-modified pid can never terminate an unrelated process.

import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { clearReclaimKeys, reclaimAbandoned } from "./lock-reclaim";

export interface PidRecord {
  pid: number;
  token: string;
  startedMs: number;
}

export class SingletonLockError extends Error {}

function lockPath(root: string): string {
  return path.join(root, "daemon.lock");
}
function pidPath(root: string): string {
  return path.join(root, "daemon.pid");
}

/** Acquire the singleton lock or throw. Returns the pid record + a release fn. */
export function acquireSingleton(root: string, nowMs: number): { record: PidRecord; release: () => void } {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = lockPath(root);
  const record: PidRecord = { pid: process.pid, token: randomBytes(12).toString("hex"), startedMs: nowMs };
  for (let attempt = 0; ; attempt++) {
    // The lock file carries its owner, written in the same open that creates it, so a contender never has to guess
    // whether a lock without a pidfile is abandoned or just starting.
    try {
      const fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(record));
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
    }
    if (attempt >= 3) throw new SingletonLockError("another gman-hooks daemon start is in progress");
    const seen = lstatOrNull(lock);
    if (!seen) continue;
    const v = judgeLock(root, lock, seen);
    // Unsafe/corrupt authority is never treated as absence: refuse rather than reclaim over an unknown identity.
    if (v.state === "unsafe") throw new SingletonLockError(`daemon pid authority is unsafe/corrupt (${v.error}); refusing to reclaim — manual review required`);
    if (v.state === "alive") throw new SingletonLockError(`another gman-hooks daemon is running (pid ${v.pid})`);
    if (v.state === "starting") throw new SingletonLockError("another gman-hooks daemon is starting");
    // Abandoned by a dead daemon: remove it through the per-generation reclaim key, so two starters can't both
    // remove and retake it (runtime/lock-reclaim.ts).
    const r = reclaimAbandoned(lock, seen, (cur) => judgeLock(root, lock, cur).state === "abandoned", { keyStaleMs: RECLAIM_KEY_STALE_MS });
    if (r === "busy") throw new SingletonLockError("another gman-hooks daemon start is reclaiming the lock");
  }
  clearReclaimKeys(lock);
  const tmp = `${pidPath(root)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, pidPath(root));
  const release = () => {
    try { fs.unlinkSync(pidPath(root)); } catch { /* ok */ }
    const owner = readLockOwner(lock);
    if (owner.state === "valid" && owner.record.token !== record.token) return; // not ours any more
    try { fs.unlinkSync(lock); } catch { /* ok */ }
  };
  return { record, release };
}

// An empty daemon.lock is either a pre-owner-record version's lock (its owner is in daemon.pid) or, for a few
// microseconds, one being created. Treat it as abandoned only once it's older than this and daemon.pid shows no
// live daemon.
const STARTING_GRACE_MS = 5_000;
const RECLAIM_KEY_STALE_MS = 5_000;

type LockVerdict =
  | { state: "alive"; pid: number }
  | { state: "abandoned" }
  | { state: "starting" }
  | { state: "unsafe"; error: string };

function judgeLock(root: string, lock: string, st: fs.Stats): LockVerdict {
  const owner = readLockOwner(lock);
  if (owner.state === "unsafe_or_corrupt") return { state: "unsafe", error: `daemon.lock: ${owner.error}` };
  if (owner.state === "valid") return isAlive(owner.record.pid) ? { state: "alive", pid: owner.record.pid } : { state: "abandoned" };
  if (owner.state === "absent") return { state: "abandoned" }; // removed meanwhile; the caller re-checks before acting
  const pid = readPidAuthority(root);
  if (pid.state === "unsafe_or_corrupt") return { state: "unsafe", error: pid.error };
  if (pid.state === "valid" && isAlive(pid.record.pid)) return { state: "alive", pid: pid.record.pid };
  return Date.now() - st.mtimeMs > STARTING_GRACE_MS ? { state: "abandoned" } : { state: "starting" };
}

function readLockOwner(lock: string): AuthorityRead<PidRecord> | { state: "empty" } {
  const st = lstatOrNull(lock);
  if (!st) return { state: "absent" };
  if (st.isFile() && st.size === 0) return { state: "empty" };
  const r = readAuthorityFile(lock);
  if (r.state !== "valid") return r;
  const o = r.record;
  if (!Number.isInteger(o?.pid) || o.pid <= 0 || typeof o.token !== "string" || !/^[0-9a-f]+$/.test(o.token)) {
    return { state: "unsafe_or_corrupt", error: "lock owner schema invalid" };
  }
  return { state: "valid", record: o as PidRecord };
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
 * Three-state authority read. Only a verified ENOENT is `absent`; a valid record
 * requires a no-follow descriptor to a regular, current-user-owned, 0600 file
 * with a strict schema (pid positive int, token hex, startedMs int). Everything
 * else — symlink, foreign owner, loose mode, malformed JSON/schema — is
 * `unsafe_or_corrupt`: never treated as absence, never reclaimed, file preserved.
 */
export type AuthorityRead<T> = { state: "absent" } | { state: "valid"; record: T } | { state: "unsafe_or_corrupt"; error: string };

function readAuthorityFile(p: string): AuthorityRead<any> {
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    if (e?.code === "ENOENT") return { state: "absent" };
    return { state: "unsafe_or_corrupt", error: e?.code === "ELOOP" ? "symlinked authority file" : `unreadable (${e?.code ?? "?"})` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { state: "unsafe_or_corrupt", error: "not a regular file" };
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid) return { state: "unsafe_or_corrupt", error: "not owned by the current user" };
    if ((st.mode & 0o777) !== 0o600) return { state: "unsafe_or_corrupt", error: `unsafe mode ${(st.mode & 0o777).toString(8)}` };
    let obj: any;
    try {
      obj = JSON.parse(fs.readFileSync(fd, "utf8"));
    } catch {
      return { state: "unsafe_or_corrupt", error: "malformed JSON" };
    }
    return { state: "valid", record: obj };
  } finally {
    fs.closeSync(fd);
  }
}

export function readPidAuthority(root: string): AuthorityRead<PidRecord> {
  const r = readAuthorityFile(pidPath(root));
  if (r.state !== "valid") return r;
  const o = r.record;
  if (!Number.isInteger(o?.pid) || o.pid <= 0 || typeof o.token !== "string" || !/^[0-9a-f]+$/.test(o.token) || !Number.isInteger(o.startedMs)) {
    return { state: "unsafe_or_corrupt", error: "pidfile schema invalid" };
  }
  return { state: "valid", record: o as PidRecord };
}

export function readHeartbeatAuthority(root: string): AuthorityRead<any> {
  const r = readAuthorityFile(path.join(root, "heartbeat.json"));
  if (r.state !== "valid") return r;
  const o = r.record;
  // token is optional here (a pipeline shell's late-count heartbeat has none);
  // identity-critical consumers separately require a token match, so a token-less
  // heartbeat can never authorize a stop or read as a running daemon.
  if (!Number.isInteger(o?.pid) || !Number.isInteger(o.updatedMs) || (o.token !== undefined && typeof o.token !== "string")) {
    return { state: "unsafe_or_corrupt", error: "heartbeat schema invalid" };
  }
  return { state: "valid", record: o };
}

/** Back-compat convenience: valid → record; absent or unsafe → null (callers needing the distinction use readPidAuthority). */
export function readPid(root: string): PidRecord | null {
  const r = readPidAuthority(root);
  return r.state === "valid" ? r.record : null;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM"; // exists but not signalable by us
  }
}

export interface StopResult {
  ok: boolean;
  reason: string;
}

/**
 * Validate identity before signalling. Requires a pidfile with a token and
 * a heartbeat proving the process is our live daemon; refuses otherwise.
 */
export function stopDaemon(root: string, nowMs: number, heartbeatStaleMs = 5000, signal: (pid: number, sig: NodeJS.Signals) => void = (p, s) => process.kill(p, s)): StopResult {
  const pidR = readPidAuthority(root);
  // Unsafe authority is never absence: preserve the file, act on nothing.
  if (pidR.state === "unsafe_or_corrupt") return { ok: false, reason: "authority_unsafe" };
  if (pidR.state === "absent") return { ok: false, reason: "no_pidfile" };
  const rec = pidR.record;
  if (!isAlive(rec.pid)) {
    try { fs.unlinkSync(pidPath(root)); } catch { /* ok */ }
    try { fs.unlinkSync(lockPath(root)); } catch { /* ok */ }
    return { ok: false, reason: "not_running_cleaned" };
  }
  // Cross-check a fresh heartbeat written by our daemon at this root: pid and
  // the same token bound into both pidfile and heartbeat.
  const hbR = readHeartbeatAuthority(root);
  if (hbR.state === "unsafe_or_corrupt") return { ok: false, reason: "authority_unsafe" };
  const hb = hbR.state === "valid" ? hbR.record : null;
  if (!hb || hb.pid !== rec.pid || hb.token !== rec.token) return { ok: false, reason: "identity_mismatch" };
  if (nowMs - hb.updatedMs > heartbeatStaleMs) return { ok: false, reason: "stale_heartbeat" };
  signal(rec.pid, "SIGTERM");
  return { ok: true, reason: "signalled" };
}
