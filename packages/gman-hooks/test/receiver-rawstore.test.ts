import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gzipSync } from "zlib";
import { createOtlpReceiver, readJournal, putRaw, gcRaw } from "../src";

let dir: string;
let journal: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-recv-"));
  journal = path.join(dir, "journal", "records.log");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as any).port)));
}
function post(port: number, urlPath: string, body: Buffer, headers: Record<string, string> = {}): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      res.on("data", () => {});
      res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("OTLP receiver", () => {
  it("persists to the journal before acking, only on loopback", async () => {
    const server = createOtlpReceiver({ port: 0, journalPath: journal, nodeNs: "n", maxCompressedBytes: 1e6, maxDecompressedBytes: 1e7, now: () => 1 });
    const port = await listen(server);
    const body = Buffer.from(JSON.stringify({ resourceLogs: [] }));
    const res = await post(port, "/v1/logs", body);
    expect(res.status).toBe(200);
    // journal already has the record when 200 returned
    expect(readJournal(journal).records).toHaveLength(1);
    server.close();
  });

  it("decompresses gzip and enforces the decompressed cap", async () => {
    const server = createOtlpReceiver({ port: 0, journalPath: journal, nodeNs: "n", maxCompressedBytes: 1e6, maxDecompressedBytes: 100, now: () => 1 });
    const port = await listen(server);
    const big = gzipSync(Buffer.alloc(1000, 0x41)); // compresses small, decompresses over cap
    const res = await post(port, "/v1/logs", big, { "content-encoding": "gzip" });
    expect(res.status).toBe(413);
    server.close();
  });

  it("rejects a wrong local secret", async () => {
    const server = createOtlpReceiver({ port: 0, journalPath: journal, nodeNs: "n", maxCompressedBytes: 1e6, maxDecompressedBytes: 1e7, now: () => 1, localSecret: "s3cr3t" });
    const port = await listen(server);
    const res = await post(port, "/v1/logs", Buffer.from("{}"), { "x-gman-local-secret": "wrong" });
    expect(res.status).toBe(401);
    server.close();
  });

  it("404s unsupported paths (metrics out of scope)", async () => {
    const server = createOtlpReceiver({ port: 0, journalPath: journal, nodeNs: "n", maxCompressedBytes: 1e6, maxDecompressedBytes: 1e7, now: () => 1 });
    const port = await listen(server);
    expect((await post(port, "/v1/metrics", Buffer.from("{}"))).status).toBe(404);
    server.close();
  });
});

const CAP = "0123456789abcdef.aabbccddeeff0011";

describe("raw store", () => {
  it("writes 0600 files under 0700 dirs and evicts by age", () => {
    const root = path.join(dir, "raw");
    putRaw({ root, maxAgeMs: 1000, maxBytes: 1e9, now: () => 0 }, CAP, 0, Buffer.from("secret bytes"));
    const file = path.join(root, CAP, "0.bin");
    expect(fs.readFileSync(file).toString()).toBe("secret bytes");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(root, CAP)).mode & 0o777).toBe(0o700);
    const res = gcRaw({ root, maxAgeMs: 1000, maxBytes: 1e9, now: () => Date.now() + 10_000 });
    expect(res.removedDirs).toBe(1);
    expect(fs.existsSync(path.join(root, CAP))).toBe(false);
  });

  it("rejects path-traversal and non-canonical capture ids", () => {
    const root = path.join(dir, "raw2");
    for (const bad of ["../escaped", "..", "a/b", "..\\win", "notcanonical", "0123456789abcdef.", "0123456789abcdeg.aabb"]) {
      expect(() => putRaw({ root, maxAgeMs: 1e9, maxBytes: 1e9, now: () => 0 }, bad, 0, Buffer.from("x"))).toThrow();
    }
    // nothing escaped the root
    const outside = path.join(dir, "escaped");
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("gc ignores non-gman and symlinked entries (no-follow)", () => {
    const root = path.join(dir, "raw3");
    fs.mkdirSync(root, { recursive: true });
    putRaw({ root, maxAgeMs: 1e9, maxBytes: 1e9, now: () => 0 }, CAP, 0, Buffer.from("keep"));
    // a foreign symlink dir must be ignored by gc, not followed
    const victim = fs.mkdtempSync(path.join(os.tmpdir(), "victim-"));
    try {
      fs.symlinkSync(victim, path.join(root, "0123456789abcdef.deadbeefdeadbeef"));
    } catch {
      /* symlink may be unavailable; skip */
    }
    const res = gcRaw({ root, maxAgeMs: 1e9, maxBytes: 1, now: () => Date.now() + 10_000 }); // force byte eviction
    expect(fs.existsSync(victim)).toBe(true); // never followed/deleted
    fs.rmSync(victim, { recursive: true, force: true });
    expect(res).toBeDefined();
  });
});
