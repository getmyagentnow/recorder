import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveCredential, loadCredential, assertNoSecret, isValidKeyShape } from "../src";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-cred-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("credential file", () => {
  it("stores 0600", () => {
    const credFile = path.join(dir, "credentials.json");
    // Canonical key form: gman_dev_sk_ + 32 lowercase hex (strict client validator).
    const canonical = "gman_dev_sk_0123456789abcdef0123456789abcdef";
    saveCredential(credFile, canonical);
    expect(loadCredential(credFile)).toBe(canonical);
    expect(fs.statSync(credFile).mode & 0o777).toBe(0o600);
  });
  it("rejects bad key + secret-bearing manifest", () => {
    expect(isValidKeyShape("nope")).toBe(false);
    expect(() => saveCredential(path.join(dir, "c.json"), "nope")).toThrow();
    expect(() => assertNoSecret({ note: "gman_dev_sk_leak" })).toThrow();
  });
});
