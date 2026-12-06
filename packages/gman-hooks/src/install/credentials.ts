// Credential handling. The gman_dev_sk_ key is never written to
// .claude/settings.json, a project file, process args, or the install manifest.
// Store: a 0600 user config file, opened with symlink/type/perms/size
// hardening. (OS keychain integration is a later, platform-specific enhancement —
// Keeps the interface portable.)

import fs from "fs";
import path from "path";

// Canonical strict form of a new UI-generated key: gman_dev_sk_ + 32 lowercase hex
// (matches randomBytes(16).toString("hex")). The client validator is intentionally
// strict; legacy/unknown-format keys must be rotated to a canonical key rather than
// weakening this regex (their plaintext cannot be audited from stored hashes).
const KEY_RE = /^gman_dev_sk_[0-9a-f]{32}$/;

/** Max bytes we will read for a credential file before parsing (defense-in-depth). */
export const CREDENTIAL_FILE_MAX_BYTES = 4 * 1024;

export interface StoredCredential {
  // Deliberately only the key; no tenant/agent — those are server-derived.
  api_key: string;
}

export function isValidKeyShape(key: string): boolean {
  return KEY_RE.test(key);
}

export type CredentialFileReason =
  | "credential_file_symlink"
  | "credential_file_unsafe_permissions"
  | "credential_file_too_large"
  | "credential_file_malformed";

/** File-level load result. Shape validation is the provider's concern, not this. */
export type FileCredentialLoad =
  | { status: "absent" }
  | { status: "ok"; apiKey: string }
  | { status: "error"; reason: CredentialFileReason };

/**
 * Validate the credential directory itself: it must exist as a real directory
 * (lstat — never follow a symlinked dir), be owned by the current uid, and grant no
 * group/other access (owner-only permissions; 0700 as written, but 0500 etc. also pass).
 * An unsafe/attacker-writable parent directory is as dangerous as an unsafe key file.
 */
export function checkCredentialDir(dir: string): { missing: true } | { ok: true } | { ok: false; reason: CredentialFileReason } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return { missing: true };
    return { ok: false, reason: "credential_file_unsafe_permissions" };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "credential_file_symlink" };
  if (!st.isDirectory()) return { ok: false, reason: "credential_file_unsafe_permissions" };
  if (typeof st.uid === "number" && typeof process.getuid === "function" && st.uid !== process.getuid()) {
    return { ok: false, reason: "credential_file_unsafe_permissions" };
  }
  if ((st.mode & 0o077) !== 0) return { ok: false, reason: "credential_file_unsafe_permissions" }; // group/other access present (not owner-only)
  return { ok: true };
}

/**
 * Load the credential file with hardening: O_NOFOLLOW (reject symlinks), a
 * safe parent dir, regular-file + current-uid-owner + owner-only-permission checks
 * (no group/other access; written 0600), and a size bound before JSON parse.
 * Returns a discriminated result with a closed reason code — never a raw exception.
 */
export function loadCredentialFile(file: string): FileCredentialLoad {
  // Validate the parent directory before touching the file.
  const dcheck = checkCredentialDir(path.dirname(file));
  if ("missing" in dcheck) return { status: "absent" }; // no dir ⇒ no file
  if (!dcheck.ok) return { status: "error", reason: dcheck.reason };

  let fd: number;
  try {
    // O_NOFOLLOW: a symlink at `file` fails with ELOOP rather than being followed.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    if (e && (e.code === "ENOENT")) return { status: "absent" };
    if (e && (e.code === "ELOOP" || e.code === "EMLINK")) return { status: "error", reason: "credential_file_symlink" };
    // Anything else opening the file is treated as an unsafe/permission problem.
    return { status: "error", reason: "credential_file_unsafe_permissions" };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { status: "error", reason: "credential_file_symlink" }; // non-regular type
    if (typeof st.uid === "number" && typeof process.getuid === "function" && st.uid !== process.getuid()) {
      return { status: "error", reason: "credential_file_unsafe_permissions" };
    }
    if ((st.mode & 0o077) !== 0) return { status: "error", reason: "credential_file_unsafe_permissions" }; // group/other bits set
    if (st.size > CREDENTIAL_FILE_MAX_BYTES) return { status: "error", reason: "credential_file_too_large" };
    // Complete read loop — a single readSync may return fewer bytes than requested.
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    let apiKey: unknown;
    try {
      apiKey = (JSON.parse(buf.subarray(0, off).toString("utf8")) as StoredCredential)?.api_key;
    } catch {
      return { status: "error", reason: "credential_file_malformed" };
    }
    if (typeof apiKey !== "string" || apiKey.length === 0) return { status: "error", reason: "credential_file_malformed" };
    return { status: "ok", apiKey };
  } finally {
    try { fs.closeSync(fd); } catch { /* best effort */ }
  }
}

export function saveCredential(file: string, apiKey: string): void {
  if (!isValidKeyShape(apiKey)) throw new Error("invalid gman_dev_sk_ key shape");
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir does not fix an existing unsafe dir — validate after (owner/symlink/0700).
  const dcheck = checkCredentialDir(dir);
  if (!("ok" in dcheck) || dcheck.ok !== true) throw new Error(`unsafe credential directory (${(dcheck as any).reason ?? "missing"})`);

  // Unique temp with exclusive, no-follow create — never clobber/follow an existing
  // (possibly attacker-planted) temp file.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const data = Buffer.from(JSON.stringify({ api_key: apiKey } satisfies StoredCredential));
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    let off = 0;
    while (off < data.length) off += fs.writeSync(fd, data, off, data.length - off, null); // complete write loop
    fs.fsyncSync(fd);
    fs.closeSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* may already be closed */ }
    try { fs.unlinkSync(tmp); } catch { /* clean the temp on failure */ }
    throw e;
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* clean the orphaned temp */ }
    throw e;
  }
  try {
    const dfd = fs.openSync(dir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch { /* directory fsync unsupported on some platforms — best effort */ }
}

/** @deprecated use loadCredentialFile — kept for existing callers/tests. */
export function loadCredential(file: string): string | null {
  const r = loadCredentialFile(file);
  return r.status === "ok" ? r.apiKey : null;
}

/** Guard: assert an object about to be persisted (manifest) has no secret. */
export function assertNoSecret(obj: unknown): void {
  const s = JSON.stringify(obj ?? {});
  if (/gman_dev_sk_/.test(s)) throw new Error("refusing to persist an object containing an API key");
}
