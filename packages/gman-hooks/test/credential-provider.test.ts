// Fail-closed credential precedence + credentialId/keyPrefix contracts.

import { describe, expect, it } from "vitest";
import {
  StaticCredentialProvider,
  EnvCredentialProvider,
  resolveCredential,
  keyPrefixOf,
  credentialIdOf,
  isValidKeyShape,
} from "../src";

const VALID = "gman_dev_sk_" + "0".repeat(32);
const VALID2 = "gman_dev_sk_" + "1".repeat(32);
// Two different valid keys that share the same 8-char display prefix (abcdef01).
const PFX_A = "gman_dev_sk_abcdef01" + "0".repeat(24);
const PFX_B = "gman_dev_sk_abcdef01" + "1".repeat(24);

describe("credential resolution (fail closed)", () => {
  it("strict shape: canonical accepted, junk/legacy-loose rejected, no trimming", () => {
    expect(isValidKeyShape(VALID)).toBe(true);
    expect(isValidKeyShape("gman_dev_sk_ABC123")).toBe(false); // uppercase/short
    expect(isValidKeyShape("gman_dev_sk_" + "0".repeat(31))).toBe(false); // too short
    expect(isValidKeyShape("  " + VALID + "  ")).toBe(false); // never trimmed into validity
  });

  it("invalid runtime credential does not fall back to a valid env key", () => {
    const r = resolveCredential([
      new StaticCredentialProvider("gman_dev_sk_BADSHAPE"),
      new EnvCredentialProvider({ GMAN_API_KEY: VALID } as any),
    ]);
    expect(r.status).toBe("invalid");
    if (r.status === "invalid") { expect(r.source).toBe("runtime"); expect(r.reason).toBe("credential_invalid_shape"); }
  });

  it("invalid ENV credential does not fall back to a valid file provider", () => {
    // A trivial always-valid stand-in for the file provider to prove precedence stops at env.
    const fileLike = { name: "file" as const, resolve: () => ({ status: "valid" as const, apiKey: VALID2, source: "file" as const, keyPrefix: keyPrefixOf(VALID2), credentialId: credentialIdOf(VALID2) }) };
    const r = resolveCredential([new EnvCredentialProvider({ GMAN_API_KEY: "gman_dev_sk_NOPE" } as any), fileLike]);
    expect(r.status).toBe("invalid");
    if (r.status === "invalid") expect(r.source).toBe("env");
  });

  it("absent everywhere → absent", () => {
    const r = resolveCredential([new StaticCredentialProvider(undefined), new EnvCredentialProvider({} as any)]);
    expect(r.status).toBe("absent");
  });

  it("first valid wins with source + keyPrefix + credentialId", () => {
    const r = resolveCredential([new StaticCredentialProvider(undefined), new EnvCredentialProvider({ GMAN_API_KEY: VALID } as any)]);
    expect(r.status).toBe("valid");
    if (r.status === "valid") {
      expect(r.source).toBe("env");
      expect(r.keyPrefix).toBe("00000000");
      expect(r.credentialId).toBe(credentialIdOf(VALID));
      expect(r.credentialId).not.toContain("gman_dev_sk_"); // digest, not the key
    }
  });

  it("credentialId (SHA-256) distinguishes keys that share the same 8-char keyPrefix", () => {
    expect(keyPrefixOf(PFX_A)).toBe(keyPrefixOf(PFX_B)); // identical display prefix
    expect(credentialIdOf(PFX_A)).not.toBe(credentialIdOf(PFX_B)); // different identity
    expect(credentialIdOf(PFX_A)).toHaveLength(64); // full sha256 hex
  });
});
