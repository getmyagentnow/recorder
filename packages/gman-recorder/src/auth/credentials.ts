// Credential enrollment + resolution.
//
// The API key is a secret: stored only in <GMAN_HOME>/credentials.json (0600,
// atomic), never in argv/history/logs/output. This module never prints the key;
// status shows a masked fingerprint only. Enrollment shape is validated (single
// line, bounded size, no control chars). Precedence is fail-closed: the
// GMAN_API_KEY env override wins, but an invalid env credential is surfaced — it
// never silently falls back to a valid enrolled file.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists, removeOwnedFile, DurabilityError } from "../runtime/secure-io.ts";
import type { GmanLayout } from "../runtime/paths.ts";

export const ENV_KEY = "GMAN_API_KEY";
const MIN_LEN = 8;
const MAX_LEN = 4096;

export class CredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialError";
  }
}

export const fingerprint = (v: string): string => "sha256:" + createHash("sha256").update(v, "utf8").digest("hex");

/** Validate the shape of an API key; throws (never echoes the value). */
export function validateApiKeyShape(key: unknown): asserts key is string {
  if (typeof key !== "string") throw new CredentialError("api key must be a string");
  if (key.length === 0) throw new CredentialError("api key is empty");
  if (key.length < MIN_LEN) throw new CredentialError("api key is too short");
  if (key.length > MAX_LEN) throw new CredentialError("api key is too long");
  if (/[\r\n]/.test(key)) throw new CredentialError("api key must be a single line");
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(key)) throw new CredentialError("api key contains control characters");
  if (key.trim() !== key) throw new CredentialError("api key has surrounding whitespace");
}

/** A masked reference to a key: last-4 + a short sha256 prefix. Never the secret. */
export function maskKey(key: string): string {
  const fp = fingerprint(key).slice(0, "sha256:".length + 12);
  const tail = key.length >= 4 ? key.slice(-4) : "";
  return `••••${tail} (${fp})`;
}

/** Enroll a key (validated) into 0600 state. Refuses to overwrite an unlocked (non-0600) file. */
export function login(L: GmanLayout, key: string): { fingerprint: string } {
  validateApiKeyShape(key);
  try {
    safeWriteFileAtomic(L.credentialsPath, JSON.stringify({ api_key: key }, null, 2) + "\n", { mode: 0o600, requireExistingMode: 0o600, trustedRoot: L.root });
  } catch (e: any) {
    throw new CredentialError(`refusing to write the credential: ${e?.message ?? e}`);
  }
  return { fingerprint: fingerprint(key) };
}

/** Remove the enrolled credential only after validating it as owned regular 0600 state. */
export function logout(L: GmanLayout): { removed: boolean } {
  try {
    return { removed: removeOwnedFile(L.credentialsPath, L.root, 0o600) };
  } catch (e: any) {
    if (e instanceof DurabilityError) throw e; // surface durability distinctly
    throw new CredentialError(`refusing to remove the credential: ${e?.message ?? e}`);
  }
}

/** Read the enrolled key from validated 0600 state, or null if none. */
export function readStoredCredential(L: GmanLayout): string | null {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(L.credentialsPath, L.root, 0o600);
  } catch (e: any) {
    throw new CredentialError(`enrolled credential is unsafe/unreadable: ${e?.message ?? e}`);
  }
  if (raw == null) return null;
  let key: unknown;
  try {
    key = JSON.parse(raw.toString("utf8"))?.api_key;
  } catch {
    throw new CredentialError("enrolled credential is not valid JSON");
  }
  if (typeof key !== "string") throw new CredentialError("enrolled credential has no api_key");
  return key;
}

/**
 * Normalize non-interactive (`--stdin`) enrollment input. Reject TTY/non-TTY
 * ambiguity and a multi-line/oversized payload; strip a single trailing newline;
 * validate the shape. Never returns or logs anything but the key itself.
 */
export function enrollFromStdin(raw: string, opts: { isTTY: boolean }): string {
  if (opts.isTTY) throw new CredentialError("refusing --stdin on a TTY (ambiguous); pipe the key from a file descriptor or secret manager");
  if (raw.length > MAX_LEN + 2) throw new CredentialError("stdin credential is too large");
  const stripped = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (/[\r\n]/.test(stripped)) throw new CredentialError("stdin credential must be a single line");
  validateApiKeyShape(stripped);
  return stripped;
}

export type CredentialSource = "env" | "file" | "none";
export interface CredentialResolution {
  source: CredentialSource;
  present: boolean;
  valid: boolean;
  fingerprint?: string;
  error?: string;
}

/**
 * Resolve the active credential with fail-closed precedence: the env override
 * wins when present, and an invalid env override is surfaced (valid:false) rather
 * than falling through to a valid enrolled file.
 */
export function resolveCredential(L: GmanLayout, env: NodeJS.ProcessEnv = process.env): CredentialResolution {
  const envVal = env[ENV_KEY];
  if (envVal != null) {
    // The override is present (even if empty). Fail-closed: an explicitly present
    // but empty/invalid override resolves invalid — it never falls back to the file.
    try {
      validateApiKeyShape(envVal);
      return { source: "env", present: true, valid: true, fingerprint: fingerprint(envVal) };
    } catch (e: any) {
      return { source: "env", present: true, valid: false, error: e instanceof CredentialError ? e.message : "invalid env credential" };
    }
  }
  let stored: string | null;
  try {
    stored = readStoredCredential(L);
  } catch (e: any) {
    return { source: "file", present: true, valid: false, error: e instanceof CredentialError ? e.message : "unreadable credential" };
  }
  if (stored == null) return { source: "none", present: false, valid: false };
  try {
    validateApiKeyShape(stored);
    return { source: "file", present: true, valid: true, fingerprint: fingerprint(stored) };
  } catch (e: any) {
    return { source: "file", present: true, valid: false, error: e instanceof CredentialError ? e.message : "invalid stored credential" };
  }
}

export interface AuthStatus {
  source: CredentialSource;
  valid: boolean;
  masked?: string; // present only for a valid credential; never the raw key
  error?: string;
}

/** Status names the active source and shows a masked fingerprint — never the key. */
export function authStatus(L: GmanLayout, env: NodeJS.ProcessEnv = process.env): AuthStatus {
  const r = resolveCredential(L, env);
  const status: AuthStatus = { source: r.source, valid: r.valid };
  if (r.error) status.error = r.error;
  if (r.valid) {
    const key = r.source === "env" ? env[ENV_KEY]! : readStoredCredential(L)!;
    status.masked = maskKey(key);
  }
  return status;
}
