// Privacy enforcement for the metadata-only projection.
// Everything here runs before an activity can be emitted. There is no bypass:
// unknown values never enter output; only names/types do.

import path from "path";
import type { UnknownFieldName } from "../schema/activity";

/** Fields dropped from any source before projection; names are recorded. */
export const STRIP_FIELDS = [
  "user.email",
  "user.id",
  "user.account_id",
  "user.account_uuid",
  "organization.id",
  "terminal.type",
  "transcript_path",
  "agent_transcript_path",
  "cwd",
] as const;

// Secret patterns adapted from an existing redactor rule set. Regex is not claimed sufficient for arbitrary content — which is
// why command text and unknown values are excluded from output entirely; this
// pass only guards the small allowlisted string surfaces (paths, names).
const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/,
  /Bearer\s+[A-Za-z0-9._\-+/=]{8,}/i,
  /gman_dev_sk_[A-Za-z0-9]{4,}/,
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, // JWT-shaped
  /[A-Fa-f0-9]{40,}/, // long hex token
];

export function containsSecret(s: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(s));
}

/** Max length for any untrusted string that leaves the normalizer. */
export const MAX_METADATA_STRING = 128;

/**
 * The one central policy for untrusted strings entering
 * canonical output — bounded length + secret redaction. Applied to names,
 * event types, tool/server/agent identifiers, models, decision sources,
 * correlation IDs, and caller-supplied capture ids alike.
 */
export function safeMetadataString(s: string, maxLen: number = MAX_METADATA_STRING): string {
  let out = s.length > maxLen ? s.slice(0, maxLen) : s;
  if (containsSecret(out)) return "[REDACTED]";
  return out;
}

// Fields whose values are library-generated constants/enums or already-safe
// derived values; everything else stringy gets the central policy.
const SANITIZE_SKIP = new Set([
  "schema_version",
  "activity_type",
  "content_scope",
  "execution_status",
  "normalization_status",
  "preview_state",
  "paths",
  "occurred_at",
  "observed_at",
  "normalizer_version",
  "orphan_reason",
  "session_source",
  "phase",
  "provider",
  "decision", // enum accept|reject (the sibling "source" IS sanitized)
  "command_category", // closed enum computed by classifyCommand
]);

/**
 * Final choke point — walks an emitted activity and applies
 * safeMetadataString to every untrusted string value (including
 * unknown_field_names entries and stripped/conflict name lists). Idempotent.
 * Returns the number of redactions applied.
 */
export function sanitizeEmittedStrings(obj: unknown, parentKey = ""): number {
  let redactions = 0;
  if (obj === null || typeof obj !== "object") return 0;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const v = obj[i];
      if (typeof v === "string") {
        const safe = safeMetadataString(v);
        if (safe !== v) {
          obj[i] = safe;
          if (safe === "[REDACTED]") redactions += 1;
        }
      } else {
        redactions += sanitizeEmittedStrings(v, parentKey);
      }
    }
    return redactions;
  }
  const rec = obj as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const v = rec[key];
    if (typeof v === "string") {
      if (SANITIZE_SKIP.has(key)) continue;
      const safe = safeMetadataString(v);
      if (safe !== v) {
        rec[key] = safe;
        if (safe === "[REDACTED]") redactions += 1;
      }
    } else {
      redactions += sanitizeEmittedStrings(v, key);
    }
  }
  return redactions;
}

export interface PathResult {
  target?: string;
  paths: "relative" | "basename_only" | "absent";
  redacted: boolean;
}

/**
 * Pick the path flavor by the shape of the string, not the collector's OS.
 * A Linux collector must correctly basename a Windows path and vice versa.
 */
function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p); // drive letter or UNC
}

function basenameAny(p: string): string {
  const impl = isWindowsPath(p) ? path.win32 : path.posix;
  // Normalize separators for the chosen impl so basename is reliable.
  const base = impl.basename(p.replace(/[\\/]+$/, ""));
  return base.length > 0 ? base : p;
}

/** Relativize against cwd only when both share the same path flavor and cwd prefixes. */
export function safePath(rawPath: unknown, cwd: unknown): PathResult {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { paths: "absent", redacted: false };
  }
  const win = isWindowsPath(rawPath);
  const impl = win ? path.win32 : path.posix;
  let out: string;
  let mode: "relative" | "basename_only";

  const cwdStr = typeof cwd === "string" ? cwd : "";
  const sameFlavor = cwdStr.length > 1 && isWindowsPath(cwdStr) === win;
  // Case-insensitive prefix match for Windows, case-sensitive for POSIX.
  const prefixes = sameFlavor && (win
    ? rawPath.toLowerCase().startsWith(cwdStr.toLowerCase())
    : rawPath.startsWith(cwdStr));

  if (prefixes) {
    const rel = impl.relative(cwdStr, rawPath);
    if (rel === "") {
      out = ".";
      mode = "relative";
    } else if (rel.startsWith("..") || isWindowsPath(rel) || impl.isAbsolute(rel)) {
      out = basenameAny(rawPath);
      mode = "basename_only";
    } else {
      out = rel.split("\\").join("/"); // canonical forward slashes in output
      mode = "relative";
    }
  } else {
    out = basenameAny(rawPath);
    mode = "basename_only";
  }

  // Defense in depth: a "relative" result must never still look absolute.
  if (isWindowsPath(out) || out.startsWith("/")) {
    out = basenameAny(rawPath);
    mode = "basename_only";
  }
  if (containsSecret(out)) {
    return { target: "[REDACTED]", paths: mode, redacted: true };
  }
  return { target: out, paths: mode, redacted: false };
}

/** Per-tool target allowlist. Bash/other commands carry no text (approval). */
export function toolTarget(
  toolName: string,
  toolInput: unknown,
  cwd: unknown
): PathResult {
  if (toolInput === null || typeof toolInput !== "object") {
    return { paths: "absent", redacted: false };
  }
  const input = toolInput as Record<string, unknown>;
  switch (toolName) {
    case "Read":
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return safePath(input.file_path, cwd);
    case "Glob":
    case "Grep":
      // Only the search *path* — never the pattern (patterns can carry content).
      return safePath(input.path, cwd);
    default:
      return { paths: "absent", redacted: false };
  }
}

/** MCP naming convention (documented; untested against a live server). */
export function mcpInfo(toolName: string): { is_mcp: boolean; mcp_server?: string } {
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__.+$/.exec(toolName);
  if (m) return { is_mcp: true, mcp_server: m[1] };
  return { is_mcp: false };
}

/** Names + primitive types only, bounded. Values never leave this function. */
export function unknownFieldNames(
  obj: Record<string, unknown>,
  consumed: Set<string>,
  max: number
): UnknownFieldName[] {
  const out: UnknownFieldName[] = [];
  for (const key of Object.keys(obj).sort()) {
    if (consumed.has(key)) continue;
    if ((STRIP_FIELDS as readonly string[]).includes(key)) continue;
    if (out.length >= max) break;
    const v = obj[key];
    const type: UnknownFieldName["type"] =
      v === null ? "null" : Array.isArray(v) ? "array" : (typeof v as UnknownFieldName["type"]);
    if (["string", "number", "boolean", "object", "array", "null"].includes(type)) {
      out.push({ name: key, type });
    }
  }
  return out;
}

/** Which of the strip-list fields were present (and therefore dropped). */
export function strippedFrom(obj: Record<string, unknown>): string[] {
  return (STRIP_FIELDS as readonly string[]).filter((f) => obj[f] !== undefined);
}
