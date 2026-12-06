// The captured probe samples are pinned by checksum. Sanitized test mutations live separately
// (session-capture/) and must not alter either fixture set.
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { PROBE_SAMPLES, SESSION_CAPTURE } from "./helpers";

function sha256(p: string | Buffer): string {
  return createHash("sha256").update(typeof p === "string" ? fs.readFileSync(p) : p).digest("hex");
}

// Identifying strings from the capture machine, stored as SHA-256 digests so the check doesn't
// itself publish them. Matched against every alphanumeric token in the fixture text.
const IDENTIFYING_TOKEN_SHA256 = new Set([
  "b04ff2f77938d42ed224d06c1f5bcf5e7752782f4eeb47a5d121a04cf80a40be",
  "883f033fead6ca3897ce7d9a9be681f304749445aaed9c7e0e3fa324c39c42cc",
  "03c80ac302aec6da51a87b2e758c81f441f67725fb52aacfe10cd349b01cc6d9",
]);

describe("fixture provenance", () => {
  it("probe samples match their committed checksum manifest (self-contained)", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(PROBE_SAMPLES, "CHECKSUMS.json"), "utf8")
    ) as Record<string, string>;
    expect(Object.keys(manifest).length).toBeGreaterThanOrEqual(12);
    // Every in-package copy matches its recorded digest.
    for (const [rel, expected] of Object.entries(manifest)) {
      expect(sha256(path.join(PROBE_SAMPLES, rel)), `copy drifted: ${rel}`).toBe(expected);
    }
  });

  it("sanitization canary: no identifying strings in any fixture set", () => {
    for (const dir of [PROBE_SAMPLES, SESSION_CAPTURE]) {
      const walk = (d: string): string[] =>
        fs
          .readdirSync(d, { withFileTypes: true })
          .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
      for (const f of walk(dir)) {
        const text = fs.readFileSync(f, "utf8");
        const hit = (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).find((t) => IDENTIFYING_TOKEN_SHA256.has(sha256(Buffer.from(t))));
        expect(hit, f).toBeUndefined();
        expect(/\/Users\/(?!USER\/)[^/"\s]+/.test(text), `${f}: real macOS home path`).toBe(false);
        expect(/\/home\/(?!user\/)[^/"\s]+/.test(text), `${f}: real Linux home path`).toBe(false);
        expect(/claude-\d{6,}|private-tmp|scratchpad/.test(text), `${f}: capture-machine temp path`).toBe(false);
      }
    }
  });
});
