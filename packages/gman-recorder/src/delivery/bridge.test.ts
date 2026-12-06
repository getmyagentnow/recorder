// Delivery-bridge proofs: the recorder's durable target/consent/
// credential model maps into the pipeline's DeliveryConfig fail-closed, and the
// raw key appears only in a ready external config — never in any paused state or
// description line.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { setDeliveryTarget } from "./state.ts";
import { setForwarding } from "../consent/forwarding.ts";
import { login } from "../auth/credentials.ts";
import { resolveRecorderDelivery, describeDelivery, capturePaths, nodeNamespaceForRoot, captureRootSafe, __setGetuidForTest } from "./bridge.ts";
import { appendRecord } from "../../../gman-hooks/src/journal/writer.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const KEY = "gman_live_ABCDEFGH1234567890";
const env = (o: Record<string, string> = {}) => o as unknown as NodeJS.ProcessEnv;

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-bridge-"));
  let n = 0;
  const fresh = (): GmanLayout => {
    const parent = path.join(tmp, `e${n++}`);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    return ensureLayout(path.join(parent, ".gman"));
  };
  try {
    check("loopback target → ready against loopback; no credential involved", () => {
      const L = fresh();
      const d = resolveRecorderDelivery(L, env());
      assert.strictEqual(d.status, "ready");
      assert.ok((d as any).target.baseUrl.includes("127.0.0.1"));
      assert.strictEqual((d as any).target.apiKey, undefined, "no key attaches to loopback");
      assert.strictEqual(describeDelivery(d), "ready -> loopback");
    });

    check("external target fail-closed ladder: consent → credential presence → shape", () => {
      const L = fresh();
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example.com" });
      assert.deepStrictEqual(resolveRecorderDelivery(L, env()), { status: "paused", reason: "cloud_forwarding_disabled" });
      setForwarding(L, true);
      assert.deepStrictEqual(resolveRecorderDelivery(L, env()), { status: "paused", reason: "credential_missing" });
      assert.deepStrictEqual(resolveRecorderDelivery(L, env({ GMAN_API_KEY: "bad" })), { status: "paused", reason: "credential_invalid_shape" });
    });

    check("external + consent + valid credential → ready with the key only in the config; never in the description", () => {
      const L = fresh();
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example.com" });
      setForwarding(L, true);
      login(L, KEY);
      const d = resolveRecorderDelivery(L, env());
      assert.strictEqual(d.status, "ready");
      assert.strictEqual((d as any).target.baseUrl, "https://gw.example.com");
      assert.strictEqual((d as any).target.apiKey, KEY, "the pipeline config carries the key");
      assert.strictEqual((d as any).source, "file");
      assert.ok(!describeDelivery(d).includes(KEY), "description line is secret-free");
      // env override wins over the enrolled file (same order as resolveCredential)
      const d2 = resolveRecorderDelivery(L, env({ GMAN_API_KEY: "gman_live_ZZZZZZZZ0987654321" }));
      assert.strictEqual((d2 as any).target.apiKey, "gman_live_ZZZZZZZZ0987654321");
      assert.strictEqual((d2 as any).source, "env");
    });

    check("a changing credential accessor can never deliver an unvalidated key (read-once)", () => {
      const L = fresh();
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example.com" });
      setForwarding(L, true);
      // hostile env: first read returns a valid key, every later read an invalid one
      let reads = 0;
      const hostile = {
        get GMAN_API_KEY() {
          reads++;
          return reads === 1 ? KEY : "bad\nsecret";
        },
      } as unknown as NodeJS.ProcessEnv;
      const d = resolveRecorderDelivery(L, hostile);
      assert.strictEqual(reads, 1, "the env credential is read exactly once");
      assert.strictEqual(d.status, "ready");
      assert.strictEqual((d as any).target.apiKey, KEY, "the delivered key IS the validated value");
      // inverse order: invalid-first accessor → paused, and still only one read
      let reads2 = 0;
      const hostile2 = {
        get GMAN_API_KEY() {
          reads2++;
          return reads2 === 1 ? "bad\nsecret" : KEY;
        },
      } as unknown as NodeJS.ProcessEnv;
      const d2 = resolveRecorderDelivery(L, hostile2);
      assert.strictEqual(reads2, 1);
      assert.deepStrictEqual(d2, { status: "paused", reason: "credential_invalid_shape" });
    });

    check("an unsafe root is never a capture target (captureRootSafe)", () => {
      // absent root → false
      const parent = path.join(tmp, `cr${n++}`);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const absent = { root: path.join(parent, ".gman") } as GmanLayout;
      assert.strictEqual(captureRootSafe(absent), false, "absent root declines");
      // symlinked root → false (the reproduced defect)
      const outside = path.join(parent, "outside");
      fs.mkdirSync(outside, { mode: 0o700 });
      fs.symlinkSync(outside, path.join(parent, ".gman"));
      assert.strictEqual(captureRootSafe({ root: path.join(parent, ".gman") } as GmanLayout), false, "symlinked root declines");
      // loose-mode root → false
      const loose = path.join(parent, "loose");
      fs.mkdirSync(loose, { mode: 0o755 });
      assert.strictEqual(captureRootSafe({ root: loose } as GmanLayout), false, "0755 root declines");
      // real installed root → true; a symlinked journal component inside → false
      const L = fresh();
      assert.strictEqual(captureRootSafe(L), true);
      fs.rmSync(L.journalDir, { recursive: true });
      fs.symlinkSync(outside, L.journalDir);
      assert.strictEqual(captureRootSafe(L), false, "symlinked journal component declines");
    });

    check("final capture components are validated (type/owner/mode), not just the walk", () => {
      // node-seed: wrong mode → decline; wrong type → decline; correct 0600 file → safe
      const a = fresh();
      fs.writeFileSync(path.join(a.root, "node-seed"), "seed", { mode: 0o644 });
      assert.strictEqual(captureRootSafe(a), false, "0644 node-seed declines");
      fs.chmodSync(path.join(a.root, "node-seed"), 0o600);
      assert.strictEqual(captureRootSafe(a), true, "0600 regular node-seed is safe");
      fs.unlinkSync(path.join(a.root, "node-seed"));
      fs.mkdirSync(path.join(a.root, "node-seed"), { mode: 0o700 });
      assert.strictEqual(captureRootSafe(a), false, "a directory named node-seed declines");

      // journal dir: loose mode → decline
      const b = fresh();
      fs.chmodSync(b.journalDir, 0o755);
      assert.strictEqual(captureRootSafe(b), false, "0755 journal dir declines");
      fs.chmodSync(b.journalDir, 0o700);
      assert.strictEqual(captureRootSafe(b), true);

      // records.log: loose mode → decline; symlinked → decline; proper 0600 → safe
      const c = fresh();
      const rec = path.join(c.journalDir, "records.log");
      fs.writeFileSync(rec, "", { mode: 0o644 });
      assert.strictEqual(captureRootSafe(c), false, "0644 records.log declines");
      fs.chmodSync(rec, 0o600);
      assert.strictEqual(captureRootSafe(c), true, "0600 records.log is safe");
      fs.unlinkSync(rec);
      const ext = path.join(tmp, `rec-ext-${n++}`);
      fs.writeFileSync(ext, "", { mode: 0o600 });
      fs.symlinkSync(ext, rec);
      assert.strictEqual(captureRootSafe(c), false, "symlinked records.log declines");
    });

    check("rotated segments are validated too — a symlinked records.log.NNNN declines", () => {
      const L = fresh();
      fs.writeFileSync(path.join(L.journalDir, "records.log"), "", { mode: 0o600 });
      assert.strictEqual(captureRootSafe(L), true);
      const ext = path.join(tmp, `seg-ext-${n++}`);
      fs.writeFileSync(ext, "12345678", { mode: 0o600 }); // 8 bytes, the reproduced target
      fs.symlinkSync(ext, path.join(L.journalDir, "records.log.0001"));
      assert.strictEqual(captureRootSafe(L), false, "symlinked rotated segment declines capture");
      fs.unlinkSync(path.join(L.journalDir, "records.log.0001"));
      // a loose-mode rotated segment declines as well
      fs.writeFileSync(path.join(L.journalDir, "records.log.0002"), "", { mode: 0o644 });
      assert.strictEqual(captureRootSafe(L), false, "0644 rotated segment declines");
      // an unrelated file in journal/ is not a segment and does not decline
      fs.unlinkSync(path.join(L.journalDir, "records.log.0002"));
      fs.writeFileSync(path.join(L.journalDir, "cursor.json"), "{}", { mode: 0o644 });
      assert.strictEqual(captureRootSafe(L), true, "non-segment files are not gated");
    });

    check("the writer itself refuses a symlinked/unsafe segment at the descriptor (race-proof)", () => {
      const L = fresh();
      const base = path.join(L.journalDir, "records.log");
      const ext = path.join(tmp, `wr-ext-${n++}`);
      fs.writeFileSync(ext, "12345678", { mode: 0o600 });
      fs.symlinkSync(ext, base);
      assert.throws(() => appendRecord(base, "ns", "hook", Buffer.from("x"), { originalBytes: 1, truncated: false, atMs: 1 }), /ELOOP|symlink/i);
      assert.strictEqual(fs.readFileSync(ext, "utf8"), "12345678", "external file NOT appended to");
      // loose-mode existing segment refused at the descriptor
      fs.unlinkSync(base);
      fs.writeFileSync(base, "", { mode: 0o644 });
      assert.throws(() => appendRecord(base, "ns", "hook", Buffer.from("x"), { originalBytes: 1, truncated: false, atMs: 1 }), /unsafe mode/);
      assert.strictEqual(fs.readFileSync(base, "utf8"), "", "loose-mode segment not written");
    });

    check("foreign-owned final components decline (uid seam)", () => {
      const L = fresh();
      fs.writeFileSync(path.join(L.root, "node-seed"), "seed", { mode: 0o600 });
      fs.writeFileSync(path.join(L.journalDir, "records.log"), "", { mode: 0o600 });
      assert.strictEqual(captureRootSafe(L), true);
      __setGetuidForTest(() => 12345); // every file now reads as foreign-owned
      try {
        assert.strictEqual(captureRootSafe(L), false, "foreign-owned components decline capture");
        assert.throws(() => nodeNamespaceForRoot(L.root), /not owned/, "seed read refuses a foreign owner");
      } finally {
        __setGetuidForTest(null);
      }
      assert.strictEqual(captureRootSafe(L), true, "restored uid → safe again");
    });

    check("node-seed I/O is descriptor-validated (symlinked seed is never read or replaced)", () => {
      const L = fresh();
      const ext = path.join(tmp, `seed-ext-${n++}`);
      fs.writeFileSync(ext, "external-seed", { mode: 0o600 });
      fs.symlinkSync(ext, path.join(L.root, "node-seed"));
      assert.throws(() => nodeNamespaceForRoot(L.root), /ELOOP|symlink/i);
      assert.strictEqual(fs.readFileSync(ext, "utf8"), "external-seed", "external target untouched");
    });

    check("capture paths root at the managed home; node namespace is stable + seeded 0600", () => {
      const L = fresh();
      const p = capturePaths(L);
      assert.strictEqual(p.journal, path.join(L.root, "journal", "records.log"));
      assert.ok(p.queue.startsWith(L.root));
      const ns1 = nodeNamespaceForRoot(L.root);
      const ns2 = nodeNamespaceForRoot(L.root);
      assert.strictEqual(ns1, ns2, "namespace is stable across calls");
      assert.strictEqual(fs.statSync(path.join(L.root, "node-seed")).mode & 0o777, 0o600);
    });

    console.log(`\nbridge: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
