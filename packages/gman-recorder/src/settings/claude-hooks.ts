// Hardened Claude Code hook (un)install for the shared
// .claude/settings.json. Reuses the standard Claude hook schema/merge semantics,
// but routes the read through a no-follow owner-checked reader and the write
// through the recorder's hardened same-directory atomic writer (symlink refusal,
// owner/mode validation, random temp, fsync) — never a fixed .tmp / follow /
// unowned backup. A missing file is created; malformed JSON is refused, never
// overwritten. Ownership is matched by exact command string; foreign hooks are
// preserved.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { safeWriteFileAtomic } from "./atomic-write.ts";
import { LOCKED_HOOK_EVENTS } from "../../../gman-hooks/src/install/settings.ts";

const fp = (b: Buffer): string => "sha256:" + createHash("sha256").update(b).digest("hex");

export { LOCKED_HOOK_EVENTS };

export class ClaudeSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeSettingsError";
  }
}

interface Loaded {
  doc: any;
  mode: number;
  fingerprint: string | null; // of the raw bytes read (null iff absent)
}

/** Raw no-follow, owner-checked read. Absent → null. */
function readRawNoFollow(p: string): { bytes: Buffer; mode: number } | null {
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    if (e && e.code === "ELOOP") throw new ClaudeSettingsError(`refusing symlinked settings file: ${p}`);
    throw new ClaudeSettingsError(`cannot read settings (${e?.code ?? "IO"}): ${p}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new ClaudeSettingsError(`settings is not a regular file: ${p}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid) throw new ClaudeSettingsError(`settings is not owned by the current user: ${p}`);
    return { bytes: fs.readFileSync(fd), mode: st.mode & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

/** Parse settings bytes into a JSON object. Empty → {}; malformed / wrong shape → refuse. Pure. */
function parseSettingsDoc(bytes: Buffer, label = "settings"): any {
  const text = bytes.toString("utf8");
  if (text.trim() === "") return {};
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ClaudeSettingsError(`refusing to overwrite malformed settings: ${label}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new ClaudeSettingsError(`unexpected settings shape: ${label}`);
  return doc;
}

/** No-follow read of a settings JSON object + its raw fingerprint. Absent → null; malformed → refuse. */
function readSettingsNoFollow(p: string): Loaded | null {
  const raw = readRawNoFollow(p);
  if (raw == null) return null;
  return { doc: parseSettingsDoc(raw.bytes, p), mode: raw.mode, fingerprint: fp(raw.bytes) };
}

/** Write exact bytes, bound to the fingerprint we read: refuse if the file drifted concurrently. */
function writeSettingsBytes(p: string, bytes: Buffer, mode: number, expectedFingerprint: string | null, trustedRoot: string): void {
  safeWriteFileAtomic(p, bytes, {
    mode,
    trustedRoot,
    __beforeRename: () => {
      const now = readRawNoFollow(p);
      const nowFp = now ? fp(now.bytes) : null;
      if (nowFp !== expectedFingerprint) throw new ClaudeSettingsError(`concurrent edit detected on ${p}; refusing to overwrite`);
    },
  });
}

/**
 * Pure plan: the exact bytes installing the locked hooks into `prior` (validated
 * snapshot bytes+mode; `null` = file absent) will write, plus the events it would
 * add and the fingerprint of the input (drift/CAS binding). No filesystem access.
 */
export function planClaudeHooks(prior: { bytes: Buffer; mode: number } | null, commandFor: (event: string) => string): { added: string[]; bytes: Buffer; mode: number; fingerprint: string; readFingerprint: string | null } {
  const doc = prior ? parseSettingsDoc(prior.bytes) : {};
  const mode = prior ? prior.mode : 0o644; // shared settings is non-secret
  const hooks = (doc.hooks ??= {});
  const added: string[] = [];
  for (const event of LOCKED_HOOK_EVENTS) {
    const list: any[] = Array.isArray(hooks[event]) ? hooks[event] : (hooks[event] = []);
    const cmd = commandFor(event);
    const mine = list.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => h?.command === cmd));
    if (!mine) {
      list.push({ hooks: [{ type: "command", command: cmd, timeout: 5, async: true }] });
      added.push(event);
    }
  }
  const bytes = Buffer.from(JSON.stringify(doc, null, 2) + "\n");
  return { added, bytes, mode, fingerprint: fp(bytes), readFingerprint: prior ? fp(prior.bytes) : null };
}

/** Install the locked hooks (standard schema). Returns the events added. Idempotent. */
export function installClaudeHooks(settingsPath: string, commandFor: (event: string) => string, trustedRoot: string, opts: { __beforeWrite?: () => void } = {}): { addedEvents: string[] } {
  const plan = planClaudeHooks(readRawNoFollow(settingsPath), commandFor);
  opts.__beforeWrite?.(); // test seam: simulate a concurrent edit between read and write
  if (plan.added.length) writeSettingsBytes(settingsPath, plan.bytes, plan.mode, plan.readFingerprint, trustedRoot);
  return { addedEvents: plan.added };
}

/** Remove exactly the given owned commands; preserve foreign hooks. Returns commands removed. */
/**
 * Pure plan: remove exactly `ownedCommands` from `prior` (validated snapshot
 * bytes+mode; `null` = file absent); foreign hooks preserved. No filesystem
 * access. `removed=0` → no write is needed.
 */
export function planRemoveClaudeHooks(prior: { bytes: Buffer; mode: number } | null, ownedCommands: string[]): { removed: number; bytes: Buffer; mode: number } {
  if (!prior) return { removed: 0, bytes: Buffer.alloc(0), mode: 0o644 };
  const doc = parseSettingsDoc(prior.bytes);
  const hooks = doc.hooks ?? {};
  const owned = new Set(ownedCommands);
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    hooks[event] = hooks[event]
      .map((g: any) => {
        if (!Array.isArray(g?.hooks)) return g;
        const kept = g.hooks.filter((h: any) => !owned.has(h?.command));
        removed += g.hooks.length - kept.length;
        return { ...g, hooks: kept };
      })
      .filter((g: any) => !Array.isArray(g?.hooks) || g.hooks.length > 0);
    if (hooks[event].length === 0) delete hooks[event];
  }
  return { removed, bytes: Buffer.from(JSON.stringify(doc, null, 2) + "\n"), mode: prior.mode };
}

export function uninstallClaudeHooks(settingsPath: string, ownedCommands: string[], trustedRoot: string): { removed: number } {
  const raw = readRawNoFollow(settingsPath);
  if (!raw) return { removed: 0 };
  const plan = planRemoveClaudeHooks(raw, ownedCommands);
  if (plan.removed) writeSettingsBytes(settingsPath, plan.bytes, plan.mode, fp(raw.bytes), trustedRoot);
  return { removed: plan.removed };
}
