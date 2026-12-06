// Secret-target preflight (git tracked/ignored gate).
//
// Before writing a secret into `.claude/settings.local.json`, the file must be
// Both untracked and Git-ignored in the main checkout. The installer refuses
// otherwise and never edits a shared `.gitignore` — a local-only exclusion via
// the plumbing-resolved `info/exclude` is offered as an explicit, recorded
// per-clone mutation. The untracked+ignored check is re-run immediately before
// the final rename (a TOCTOU guard) via `assertUntrackedAndIgnored`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { safeWriteFileAtomic, assertSafeParent, assertSafeTarget } from "./atomic-write.ts";
import path from "node:path";

const contentFingerprint = (s: string): string => "sha256:" + createHash("sha256").update(s, "utf8").digest("hex");

function gitOk(args: string[], cwd: string): boolean {
  try {
    execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
}

/** True if `target` is tracked in the index/HEAD. */
export function isTracked(target: string, cwd: string): boolean {
  return gitOk(["ls-files", "--error-unmatch", target], cwd);
}

/** True if `target` is ignored by the repository's ignore rules. */
export function isIgnored(target: string, cwd: string): boolean {
  return gitOk(["check-ignore", "-q", target], cwd);
}

/** Fail-closed gate: refuse unless the secret target is untracked and ignored. */
export function assertUntrackedAndIgnored(target: string, cwd: string): void {
  if (isTracked(target, cwd)) {
    throw new Error(`refusing to write a secret to a Git-tracked file: ${target}`);
  }
  if (!isIgnored(target, cwd)) {
    throw new Error(`refusing to write a secret to a non-ignored file: ${target}`);
  }
}

export interface ExcludeOwnership {
  added: boolean;
  entry: string;
  /** fingerprint of the whole exclude file after our change (for uninstall). */
  contentFingerprint: string;
}

/**
 * Add `entry` (repo-root-relative, e.g. `.claude/settings.local.json`) to the
 * plumbing-resolved `info/exclude`, with an atomic same-directory update and
 * path/type/owner safety. Idempotent. Records an ownership fingerprint so
 * uninstall removes only its own unchanged entry. Never touches `.gitignore`.
 */
/**
 * Pure plan: the exact content adding `entry` to `priorContent` will produce
 * (idempotent; `null` = file absent). No filesystem access — the caller supplies
 * validated snapshot bytes and applies the returned content itself. `mode` is the
 * write mode (0644 — the exclude is non-secret).
 */
export function planLocalExclude(priorContent: string | null, entry: string): { added: boolean; content: string; contentFingerprint: string; mode: number } {
  const cur = priorContent ?? "";
  if (cur.split("\n").map((l) => l.trim()).includes(entry)) {
    return { added: false, content: cur, contentFingerprint: contentFingerprint(cur), mode: 0o644 };
  }
  const next = `${cur}${cur === "" || cur.endsWith("\n") ? "" : "\n"}${entry}\n`;
  return { added: true, content: next, contentFingerprint: contentFingerprint(next), mode: 0o644 };
}

export function addLocalExclude(excludePath: string, entry: string): ExcludeOwnership {
  if (!path.isAbsolute(excludePath)) throw new Error("excludePath must be absolute");
  assertSafeParent(path.dirname(excludePath));
  assertSafeTarget(excludePath);
  const plan = planLocalExclude(fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : null, entry);
  if (!plan.added) return { added: false, entry, contentFingerprint: plan.contentFingerprint };
  safeWriteFileAtomic(excludePath, plan.content, { mode: plan.mode });
  return { added: true, entry, contentFingerprint: plan.contentFingerprint };
}

/**
 * Pure plan: remove `entry` from `priorContent` (validated snapshot; `null` =
 * absent) only when the whole file still matches the recorded fingerprint.
 * `owned=false` → preserve (no write).
 */
export function planRemoveLocalExclude(priorContent: string | null, entry: string, recordedContentFingerprint: string): { owned: boolean; content: string | null } {
  if (priorContent == null) return { owned: false, content: null };
  if (contentFingerprint(priorContent) !== recordedContentFingerprint) return { owned: false, content: null };
  const kept = priorContent.split("\n").filter((l) => l.trim() !== entry);
  const next = kept.join("\n").replace(/\n+$/, "") + (kept.some((l) => l.trim() !== "") ? "\n" : "");
  return { owned: true, content: next === "\n" ? "" : next };
}

/**
 * Remove a previously-added exclude entry only when the file is provably
 * unchanged since we added it (recorded fingerprint matches). Otherwise preserve
 * and report — never edit a file the user has since touched.
 */
export function removeLocalExclude(
  excludePath: string,
  entry: string,
  recordedContentFingerprint: string
): { removed: boolean; reason?: string } {
  if (!fs.existsSync(excludePath)) return { removed: false, reason: "exclude file absent" };
  assertSafeTarget(excludePath);
  const plan = planRemoveLocalExclude(fs.readFileSync(excludePath, "utf8"), entry, recordedContentFingerprint);
  if (!plan.owned) return { removed: false, reason: "exclude file changed since install (preserved)" };
  safeWriteFileAtomic(excludePath, plan.content!, { mode: 0o644 });
  return { removed: true };
}
