// Credential providers + fail-closed precedence resolution.
//
// Precedence: runtime → env → file. The walk stops at the first non-absent result
// (fail-closed): a malformed higher-priority source can never silently fall back
// to a different identity. Providers never throw raw errors upward and never log the
// key. Additional providers (macOS Keychain, K8s Secret, AWS/Azure/GCP) implement the
// same interface and slot into the chain — the delivery worker never changes.

import crypto from "crypto";
import { isValidKeyShape, loadCredentialFile } from "../install/credentials";
import type { PauseReason } from "../config/runtime-config";

export type CredSource = "runtime" | "env" | "file";

export type CredResolution =
  | { status: "absent" }
  | { status: "valid"; apiKey: string; source: CredSource; keyPrefix: string; credentialId: string }
  | { status: "invalid"; source: CredSource; reason: PauseReason }
  | { status: "error"; source: CredSource; reason: PauseReason };

/** Display-only prefix (chars 12–20). Not unique, not auth material. */
export function keyPrefixOf(apiKey: string): string {
  return apiKey.slice(12, 20);
}
/** Non-reversible SHA-256 of the complete key — equality/change detection only. */
export function credentialIdOf(apiKey: string): string {
  return crypto.createHash("sha256").update(apiKey).digest("hex");
}

export interface CredentialProvider {
  readonly name: CredSource;
  resolve(): CredResolution;
}

function classifyPresentKey(source: CredSource, apiKey: string): CredResolution {
  if (!isValidKeyShape(apiKey)) return { status: "invalid", source, reason: "credential_invalid_shape" };
  return { status: "valid", apiKey, source, keyPrefix: keyPrefixOf(apiKey), credentialId: credentialIdOf(apiKey) };
}

/** Explicit runtime/embedding option. Absent when no key supplied. */
export class StaticCredentialProvider implements CredentialProvider {
  readonly name = "runtime" as const;
  constructor(private readonly key?: string) {}
  resolve(): CredResolution {
    if (!this.key) return { status: "absent" };
    return classifyPresentKey("runtime", this.key);
  }
}

/** Environment: GMAN_API_KEY (not GMAN_DEV_API_KEY). */
export class EnvCredentialProvider implements CredentialProvider {
  readonly name = "env" as const;
  constructor(private readonly env: NodeJS.ProcessEnv) {}
  resolve(): CredResolution {
    const raw = this.env.GMAN_API_KEY;
    if (raw === undefined || raw === "") return { status: "absent" };
    return classifyPresentKey("env", raw);
  }
}

/** Hardened 0600 file (~/.gman/credentials.json). */
export class FileCredentialProvider implements CredentialProvider {
  readonly name = "file" as const;
  constructor(private readonly file: string) {}
  resolve(): CredResolution {
    const r = loadCredentialFile(this.file);
    if (r.status === "absent") return { status: "absent" };
    if (r.status === "error") return { status: "error", source: "file", reason: r.reason };
    return classifyPresentKey("file", r.apiKey);
  }
}

/** Walk providers in order; return the first non-absent result. */
export function resolveCredential(providers: CredentialProvider[]): CredResolution {
  for (const p of providers) {
    const r = p.resolve();
    if (r.status !== "absent") return r;
  }
  return { status: "absent" };
}
