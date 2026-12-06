// Hardened credential-file loader: perms / type / symlink / size / malformed.

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCredentialFile, FileCredentialProvider, resolveDeliveryConfig, resolvePaths, saveCredential } from "../src";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-cred-"));
  file = path.join(dir, "credentials.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const VALID = "gman_dev_sk_" + "0".repeat(32);

describe("credential file hardening", () => {
  it("absent file → absent", () => {
    expect(loadCredentialFile(file).status).toBe("absent");
  });

  it("valid 0600 regular file → ok", () => {
    saveCredential(file, VALID);
    const r = loadCredentialFile(file);
    expect(r).toEqual({ status: "ok", apiKey: VALID });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("group/other-readable perms → credential_file_unsafe_permissions", () => {
    saveCredential(file, VALID);
    fs.chmodSync(file, 0o644);
    const r = loadCredentialFile(file);
    expect(r.status === "error" && r.reason).toBe("credential_file_unsafe_permissions");
  });

  it("symlink → credential_file_symlink (O_NOFOLLOW, never followed)", () => {
    const realFile = path.join(dir, "real.json");
    saveCredential(realFile, VALID);
    const link = path.join(dir, "link.json");
    fs.symlinkSync(realFile, link);
    const r = loadCredentialFile(link);
    expect(r.status === "error" && r.reason).toBe("credential_file_symlink");
  });

  it("oversized file → credential_file_too_large (bounded before parse)", () => {
    fs.writeFileSync(file, JSON.stringify({ api_key: VALID, pad: "x".repeat(8 * 1024) }), { mode: 0o600 });
    const r = loadCredentialFile(file);
    expect(r.status === "error" && r.reason).toBe("credential_file_too_large");
  });

  it("malformed JSON → credential_file_malformed", () => {
    fs.writeFileSync(file, "{ not json", { mode: 0o600 });
    const r = loadCredentialFile(file);
    expect(r.status === "error" && r.reason).toBe("credential_file_malformed");
  });

  it("unsafe parent directory (group/other bits set) → error; saveCredential refuses", () => {
    const openDir = path.join(dir, "open");
    fs.mkdirSync(openDir, { mode: 0o700 });
    fs.chmodSync(openDir, 0o777); // world-writable dir defeats a 0600 file
    const f = path.join(openDir, "credentials.json");
    fs.writeFileSync(f, JSON.stringify({ api_key: VALID }), { mode: 0o600 });
    const r = loadCredentialFile(f);
    expect(r.status === "error" && r.reason).toBe("credential_file_unsafe_permissions");
    expect(() => saveCredential(f, VALID)).toThrow(/unsafe credential directory/);
  });

  it("symlinked parent directory → credential_file_symlink (never traversed)", () => {
    const realDir = path.join(dir, "realdir");
    fs.mkdirSync(realDir, { mode: 0o700 });
    fs.writeFileSync(path.join(realDir, "credentials.json"), JSON.stringify({ api_key: VALID }), { mode: 0o600 });
    const linkDir = path.join(dir, "linkdir");
    fs.symlinkSync(realDir, linkDir);
    const r = loadCredentialFile(path.join(linkDir, "credentials.json"));
    expect(r.status === "error" && r.reason).toBe("credential_file_symlink");
  });

  it("file error fails closed via the provider and delivery config (even on loopback)", () => {
    saveCredential(file, VALID);
    fs.chmodSync(file, 0o644);
    const pr = new FileCredentialProvider(file).resolve();
    expect(pr.status).toBe("error");

    // A present-but-unsafe file is an error (not absent): pause even for a loopback target.
    const paths = resolvePaths(dir);
    // place the unsafe file at the resolved credentials path
    saveCredential(paths.credentials, VALID);
    fs.chmodSync(paths.credentials, 0o644);
    const d = resolveDeliveryConfig({ targetArg: "http://127.0.0.1:9999" }, {} as any, paths);
    expect(d.status).toBe("paused");
    if (d.status === "paused") expect(d.reason).toBe("credential_file_unsafe_permissions");
  });
});
