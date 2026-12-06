// Local raw store. Original bounded bytes, 0700 dirs / 0600 files, no
// symlink following, atomic writes, byte+age caps. Never uploaded by default.
// The cloud path uses only sanitized projection — raw stays here.

import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";

export interface RawStoreOptions {
  root: string;
  maxAgeMs: number;
  maxBytes: number;
  now: () => number;
}

// Canonical opaque capture id: <hex16>.<hex(even, >=8)>. No separators, no dots
// beyond the single delimiter — so it can never form a path segment.
const CAPTURE_ID_RE = /^[0-9a-f]{16}\.[0-9a-f]{8,}$/;

export function isCanonicalCaptureId(id: string): boolean {
  return typeof id === "string" && CAPTURE_ID_RE.test(id) && !id.includes("/") && !id.includes("\\") && !id.includes("..");
}

/** Create a dir; refuse if it (or an existing entry at that path) is a symlink. */
function safeDir(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error(`refusing symlinked path: ${dir}`);
  } catch (e: any) {
    if (e && e.code && e.code !== "ENOENT") throw e;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Resolve a child within root and assert containment (defense in depth). */
function containedPath(root: string, ...parts: string[]): string {
  const rootResolved = path.resolve(root);
  const p = path.resolve(rootResolved, ...parts);
  if (p !== rootResolved && !p.startsWith(rootResolved + path.sep)) {
    throw new Error("raw-store path escapes root");
  }
  return p;
}

/**
 * Store raw bytes under an opaque capture id. Rejects non-canonical ids and any
 * path that would escape the root; refuses to follow symlinks; uses a random
 * O_EXCL temp file. Returns nothing remotely-usable.
 */
/**
 * Store raw bytes. Idempotent + immutable: if the canonical object already
 * exists it is a no-op — the file (and its mtime, used for retention) is never
 * refreshed. Returns "written" | "exists".
 */
export function putRaw(opts: RawStoreOptions, captureId: string, recordIndex: number, bytes: Buffer): "written" | "exists" {
  if (!isCanonicalCaptureId(captureId)) throw new Error(`invalid capture id: ${JSON.stringify(captureId)}`);
  if (!Number.isInteger(recordIndex) || recordIndex < 0) throw new Error("invalid record index");
  safeDir(opts.root);
  const dir = containedPath(opts.root, captureId);
  safeDir(dir);
  const file = containedPath(dir, `${recordIndex}.bin`);
  // Immutable: an existing canonical object is never rewritten (no mtime refresh).
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) throw new Error("refusing symlinked raw object");
    return "exists";
  } catch (e: any) {
    if (e && e.code && e.code !== "ENOENT") throw e;
  }
  const tmp = containedPath(dir, `.${recordIndex}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    let w = 0;
    while (w < bytes.length) w += fs.writeSync(fd, bytes, w, bytes.length - w);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  return "written";
}

export interface RawGcResult {
  removedDirs: number;
  removedBytes: number;
}

/** Enforce age + total-byte caps; oldest-first eviction. */
export function gcRaw(opts: RawStoreOptions): RawGcResult {
  let removedDirs = 0;
  let removedBytes = 0;
  let entries: { dir: string; mtime: number; bytes: number }[] = [];
  let list: string[];
  try {
    list = fs.readdirSync(opts.root);
  } catch {
    return { removedDirs, removedBytes };
  }
  for (const name of list) {
    if (!isCanonicalCaptureId(name)) continue; // ignore anything not one of our dirs
    const dir = path.join(opts.root, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir); // lstat: never follow a symlinked entry
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue; // symlinks (isSymbolicLink) are skipped here
    let bytes = 0;
    let mtime = st.mtimeMs;
    try {
      for (const f of fs.readdirSync(dir)) {
        const fst = fs.statSync(path.join(dir, f));
        bytes += fst.size;
        mtime = Math.max(mtime, fst.mtimeMs);
      }
    } catch {
      /* ignore */
    }
    entries.push({ dir, mtime, bytes });
  }
  const now = opts.now();
  // Age eviction.
  for (const e of entries) {
    if (now - e.mtime > opts.maxAgeMs) {
      fs.rmSync(e.dir, { recursive: true, force: true });
      removedDirs += 1;
      removedBytes += e.bytes;
    }
  }
  entries = entries.filter((e) => now - e.mtime <= opts.maxAgeMs);
  // Byte-cap eviction, oldest first.
  let total = entries.reduce((n, e) => n + e.bytes, 0);
  entries.sort((a, b) => a.mtime - b.mtime);
  for (const e of entries) {
    if (total <= opts.maxBytes) break;
    fs.rmSync(e.dir, { recursive: true, force: true });
    removedDirs += 1;
    removedBytes += e.bytes;
    total -= e.bytes;
  }
  return { removedDirs, removedBytes };
}
