// Credential enrollment/resolution (masked,
// fail-closed), durable forwarding consent, and delivery-state semantics
// (capture vs delivery separate; missing consent/key pauses, never switches target).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { ensureLayout, layout, type GmanLayout } from "../runtime/paths.ts";
import { __setGetuidForTest, removeOwnedFile, DurabilityError } from "../runtime/secure-io.ts";
import {
  validateApiKeyShape,
  maskKey,
  login,
  logout,
  readStoredCredential,
  enrollFromStdin,
  resolveCredential,
  authStatus,
  fingerprint,
  CredentialError,
} from "../auth/credentials.ts";
import { readConsent, setForwarding, resolveForwarding, ConsentError } from "../consent/forwarding.ts";
import { readDeliveryTarget, setDeliveryTarget, assembleDeliveryStatus, DeliveryConfigError, type TargetConfig } from "./state.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-gateb-"));
let n = 0;
function freshEnv(): GmanLayout {
  const parent = path.join(tmp, `e${n++}`);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  return ensureLayout(path.join(parent, ".gman"));
}
const KEY = "gman_live_ABCDEFGH1234567890";
const KEY2 = "gman_live_ZYXW98765432100000";
const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;

try {
  // ---------- credentials ----------
  check("api-key shape validation rejects empty/short/multiline/control/whitespace/oversized", () => {
    assert.throws(() => validateApiKeyShape(""), CredentialError);
    assert.throws(() => validateApiKeyShape("short"), CredentialError);
    assert.throws(() => validateApiKeyShape("has\nnewline12345"), CredentialError);
    assert.throws(() => validateApiKeyShape("bad\x01control1234"), CredentialError);
    assert.throws(() => validateApiKeyShape("  spaced-out-key  "), CredentialError);
    assert.throws(() => validateApiKeyShape("x".repeat(5000)), CredentialError);
    assert.doesNotThrow(() => validateApiKeyShape(KEY));
  });

  check("login stores 0600, round-trips, and returns only a fingerprint (no plaintext)", () => {
    const L = freshEnv();
    const r = login(L, KEY);
    assert.strictEqual(fs.statSync(L.credentialsPath).mode & 0o777, 0o600);
    assert.strictEqual(readStoredCredential(L), KEY);
    assert.ok(r.fingerprint.startsWith("sha256:") && !JSON.stringify(r).includes(KEY));
  });

  check("maskKey shows last-4 + sha256 prefix, never the full secret", () => {
    const m = maskKey(KEY);
    assert.ok(m.includes(KEY.slice(-4)) && m.includes("sha256:"));
    assert.ok(!m.includes(KEY), "full key never appears");
  });

  check("logout removes the credential and proves absence", () => {
    const L = freshEnv();
    login(L, KEY);
    assert.strictEqual(logout(L).removed, true);
    assert.ok(!fs.existsSync(L.credentialsPath));
    assert.strictEqual(logout(L).removed, false); // idempotent
  });

  check("enrollFromStdin refuses a TTY, strips one trailing newline, rejects multiline", () => {
    assert.throws(() => enrollFromStdin(KEY, { isTTY: true }), /TTY/);
    assert.strictEqual(enrollFromStdin(KEY + "\n", { isTTY: false }), KEY);
    assert.throws(() => enrollFromStdin(KEY + "\n" + KEY2 + "\n", { isTTY: false }), /single line/);
  });

  check("resolveCredential precedence: env override wins; an invalid env override is fail-closed", () => {
    const L = freshEnv();
    login(L, KEY); // a valid enrolled file exists
    // valid env override wins
    let r = resolveCredential(L, env({ GMAN_API_KEY: KEY2 }));
    assert.deepStrictEqual([r.source, r.valid], ["env", true]);
    assert.strictEqual(r.fingerprint, fingerprint(KEY2));
    // Invalid env override does not silently fall back to the valid file
    r = resolveCredential(L, env({ GMAN_API_KEY: "bad" }));
    assert.deepStrictEqual([r.source, r.present, r.valid], ["env", true, false]);
    // no env → the enrolled file
    r = resolveCredential(L, env({}));
    assert.deepStrictEqual([r.source, r.valid], ["file", true]);
  });

  check("resolveCredential: none when nothing is enrolled", () => {
    const L = freshEnv();
    assert.deepStrictEqual(resolveCredential(L, env({})), { source: "none", present: false, valid: false });
  });

  check("authStatus names the source and masks; never leaks the key", () => {
    const L = freshEnv();
    login(L, KEY);
    const s = authStatus(L, env({}));
    assert.strictEqual(s.source, "file");
    assert.ok(s.valid && s.masked && !s.masked.includes(KEY));
    const se = authStatus(L, env({ GMAN_API_KEY: "bad" }));
    assert.deepStrictEqual([se.source, se.valid], ["env", false]);
    assert.ok(se.masked === undefined, "no mask for an invalid credential");
    assert.ok(!JSON.stringify(se).includes("bad") || se.error !== undefined); // never echoes the value as a key
  });

  check("a symlinked / wrong-owner / wrong-mode credential file is refused, not trusted", () => {
    const L = freshEnv();
    login(L, KEY);
    // wrong mode
    fs.chmodSync(L.credentialsPath, 0o644);
    assert.throws(() => readStoredCredential(L), CredentialError);
    assert.strictEqual(resolveCredential(L, env({})).valid, false);
    fs.chmodSync(L.credentialsPath, 0o600);
    // wrong owner (uid seam)
    const realuid = process.getuid ? process.getuid() : 0;
    __setGetuidForTest(() => realuid + 1);
    try {
      assert.throws(() => readStoredCredential(L), CredentialError);
    } finally {
      __setGetuidForTest(null);
    }
  });

  // ---------- forwarding consent ----------
  check("consent defaults off, persists across reads, and toggles", () => {
    const L = freshEnv();
    assert.strictEqual(readConsent(L), false);
    setForwarding(L, true);
    assert.strictEqual(fs.statSync(L.consentPath).mode & 0o777, 0o600);
    assert.strictEqual(readConsent(L), true);
    setForwarding(L, false);
    assert.strictEqual(readConsent(L), false);
  });

  check("resolveForwarding: env one-process override wins over the durable file", () => {
    const L = freshEnv();
    setForwarding(L, false);
    assert.deepStrictEqual(resolveForwarding(L, env({ GMAN_ENABLE_CLOUD_FORWARDING: "1" })), { enabled: true, source: "env" });
    setForwarding(L, true);
    assert.deepStrictEqual(resolveForwarding(L, env({ GMAN_ENABLE_CLOUD_FORWARDING: "0" })), { enabled: false, source: "env" });
    assert.deepStrictEqual(resolveForwarding(L, env({})), { enabled: true, source: "file" });
    assert.throws(() => resolveForwarding(L, env({ GMAN_ENABLE_CLOUD_FORWARDING: "yes" })), ConsentError);
    const L2 = freshEnv();
    assert.deepStrictEqual(resolveForwarding(L2, env({})), { enabled: false, source: "default" });
  });

  // ---------- delivery state ----------
  check("delivery target: default loopback; external round-trips; malformed refused", () => {
    const L = freshEnv();
    assert.deepStrictEqual(readDeliveryTarget(L), { kind: "loopback" });
    setDeliveryTarget(L, { kind: "external", id: "https://gateway.example.com" });
    assert.deepStrictEqual(readDeliveryTarget(L), { kind: "external", id: "https://gateway.example.com" });
    assert.throws(() => setDeliveryTarget(L, { kind: "external" } as TargetConfig), DeliveryConfigError);
  });

  check("no external target → delivery is local; capture reported independently", () => {
    const s = assembleDeliveryStatus({ captureState: "running", target: { kind: "loopback" }, forwardingEnabled: false, credential: { present: false, valid: false } });
    assert.strictEqual(s.delivery.state, "local");
    assert.strictEqual(s.capture.state, "running");
  });

  check("external + consent + valid credential → ready", () => {
    const s = assembleDeliveryStatus({ captureState: "running", target: { kind: "external", id: "https://gw.example.com" }, forwardingEnabled: true, credential: { present: true, valid: true } });
    assert.strictEqual(s.delivery.state, "ready");
    assert.strictEqual((s.delivery.target as { id: string }).id, "https://gw.example.com");
  });

  check("external + missing consent/key → paused with a typed reason; target never rewritten; outbox retained", () => {
    const base = { captureState: "running", target: { kind: "external" as const, id: "https://gw.example.com" }, credential: { present: true, valid: true } };
    const noConsent = assembleDeliveryStatus({ ...base, forwardingEnabled: false });
    assert.deepStrictEqual([noConsent.delivery.state, noConsent.delivery.reason], ["paused", "consent_disabled"]);
    const noKey = assembleDeliveryStatus({ ...base, forwardingEnabled: true, credential: { present: false, valid: false } });
    assert.deepStrictEqual([noKey.delivery.state, noKey.delivery.reason], ["paused", "missing_credential"]);
    const badKey = assembleDeliveryStatus({ ...base, forwardingEnabled: true, credential: { present: true, valid: false } });
    assert.deepStrictEqual([badKey.delivery.state, badKey.delivery.reason], ["paused", "invalid_credential"]);
    for (const s of [noConsent, noKey, badKey]) {
      assert.strictEqual(s.delivery.target.kind, "external", "target identity preserved on pause");
      assert.strictEqual((s.delivery.target as { id: string }).id, "https://gw.example.com");
      assert.strictEqual(s.delivery.outboxRetained, true, "outbox retained while paused");
    }
  });

  check("capture health is independent of delivery state (healthy capture, paused delivery)", () => {
    const s = assembleDeliveryStatus({ captureState: "running", target: { kind: "external", id: "https://gw.example.com" }, forwardingEnabled: false, credential: { present: true, valid: true } });
    assert.strictEqual(s.capture.state, "running");
    assert.strictEqual(s.delivery.state, "paused");
    const unhealthy = assembleDeliveryStatus({ captureState: "not_running", target: { kind: "loopback" }, forwardingEnabled: false, credential: { present: false, valid: false } });
    assert.strictEqual(unhealthy.capture.state, "not_running");
    assert.strictEqual(unhealthy.delivery.state, "local");
  });

  // ---------- hardening reproducers ----------
  check("an explicitly-present but empty env override is fail-closed (no fallback to the file)", () => {
    const L = freshEnv();
    login(L, KEY); // a valid enrolled file exists
    const r = resolveCredential(L, env({ GMAN_API_KEY: "" }));
    assert.deepStrictEqual([r.source, r.present, r.valid], ["env", true, false]);
    assert.strictEqual(authStatus(L, env({ GMAN_API_KEY: "" })).source, "env"); // never resolves to the file
  });

  check("external target id uses the shared gateway-origin contract (not a second regex)", () => {
    const L = freshEnv();
    // status: external without an id is no longer 'ready' — it is rejected
    assert.throws(() => assembleDeliveryStatus({ captureState: "running", target: { kind: "external" } as any, forwardingEnabled: true, credential: { present: true, valid: true } }), DeliveryConfigError);
    // the exact reproducers the gateway contract must reject:
    for (const bad of ["http://evil.example.com", "ftp://gateway.example.com", "https://gateway.example.com/path/secret_token_123", "https:////", "user:pass@host", "gw\nevil"]) {
      assert.throws(() => setDeliveryTarget(L, { kind: "external", id: bad } as any), DeliveryConfigError, `rejects ${JSON.stringify(bad)}`);
    }
    // a persisted malformed target is refused on read, too
    fs.writeFileSync(L.deliveryTargetPath, JSON.stringify({ kind: "external", id: "http://evil.example.com" }), { mode: 0o600 });
    assert.throws(() => readDeliveryTarget(L), DeliveryConfigError);
    fs.unlinkSync(L.deliveryTargetPath);
    // a valid external HTTPS origin is accepted and normalized
    setDeliveryTarget(L, { kind: "external", id: "https://gateway.example.com/" });
    assert.deepStrictEqual(readDeliveryTarget(L), { kind: "external", id: "https://gateway.example.com" });
  });

  check("login refuses to overwrite an unlocked (0644) credential; logout refuses a symlink", () => {
    const L = freshEnv();
    // seed a loose-mode credential
    fs.writeFileSync(L.credentialsPath, JSON.stringify({ api_key: KEY2 }), { mode: 0o600 });
    fs.chmodSync(L.credentialsPath, 0o644);
    assert.throws(() => login(L, KEY), CredentialError);
    assert.ok(fs.readFileSync(L.credentialsPath, "utf8").includes(KEY2), "loose file not overwritten");
    fs.unlinkSync(L.credentialsPath);
    // logout must not follow/unlink a symlinked credential path
    const ext = path.join(tmp, `ext-cred-${n}.json`);
    fs.writeFileSync(ext, JSON.stringify({ api_key: KEY2 }), { mode: 0o600 });
    fs.symlinkSync(ext, L.credentialsPath);
    assert.throws(() => logout(L), CredentialError);
    assert.ok(fs.lstatSync(L.credentialsPath).isSymbolicLink() && fs.existsSync(ext), "symlink + target untouched");
    fs.unlinkSync(L.credentialsPath);
  });

  check("a sensitive read through an intermediate 'state' symlink is refused (full component walk)", () => {
    const parent = path.join(tmp, `sym${n++}`);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const root = path.join(parent, ".gman");
    fs.mkdirSync(root, { mode: 0o700 });
    const realState = path.join(parent, "realstate");
    fs.mkdirSync(realState, { mode: 0o700 });
    fs.symlinkSync(realState, path.join(root, "state")); // intermediate 'state' is a symlink
    fs.writeFileSync(path.join(realState, "delivery-target.json"), JSON.stringify({ kind: "loopback" }), { mode: 0o600 });
    const L = layout(root);
    assert.throws(() => readDeliveryTarget(L), DeliveryConfigError); // refused, not followed
  });

  check("a missing sensitive file under a replaced (symlinked) root is refused, not treated as absent", () => {
    // .gman is a symlink to an empty directory; the target file does not exist
    const parent = path.join(tmp, `symroot${n++}`);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const empty = path.join(parent, "empty");
    fs.mkdirSync(empty, { mode: 0o700 });
    const root = path.join(parent, ".gman");
    fs.symlinkSync(empty, root); // the root itself is a symlink
    const L = layout(root);
    // read: absence is not silently reported as loopback — the unsafe root is refused
    assert.throws(() => readDeliveryTarget(L), DeliveryConfigError);
    // write: must not traverse the replaced root and create a file outside it
    assert.throws(() => setDeliveryTarget(L, { kind: "loopback" }), DeliveryConfigError);
    assert.ok(!fs.existsSync(path.join(empty, "state", "delivery-target.json")), "no file created through the symlinked root");
  });

  check("normalizeTarget reads id exactly once (no valid-then-invalid accessor TOCTOU)", () => {
    let reads = 0;
    const target: any = { kind: "external", get id() { reads++; return reads === 1 ? "https://gw.example.com" : "http://evil.example.com"; } };
    const s = assembleDeliveryStatus({ captureState: "running", target, forwardingEnabled: true, credential: { present: true, valid: true } });
    assert.strictEqual(reads, 1, "id read exactly once");
    assert.strictEqual(s.delivery.state, "ready");
    assert.strictEqual((s.delivery.target as { id: string }).id, "https://gw.example.com", "uses the validator's canonical origin, never a re-read");
    // an invalid-first accessor is rejected outright — never ready without identity
    const bad: any = { kind: "external", get id() { return "http://evil.example.com"; } };
    assert.throws(() => assembleDeliveryStatus({ captureState: "running", target: bad, forwardingEnabled: true, credential: { present: true, valid: true } }), DeliveryConfigError);
  });

  check("removal under a replaced (symlinked) root is refused even when the file is absent", () => {
    const parent = path.join(tmp, `rmroot${n++}`);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const empty = path.join(parent, "empty");
    fs.mkdirSync(empty, { mode: 0o700 });
    const root = path.join(parent, ".gman");
    fs.symlinkSync(empty, root); // the root is a symlink; the credential does not exist at the redirect
    const L = layout(root);
    assert.throws(() => logout(L), CredentialError); // refuses the unsafe root, not {removed:false}
    // and the primitive itself refuses rather than reporting absent
    assert.throws(() => removeOwnedFile(L.credentialsPath, L.root, 0o600), /unsafe/);
  });

  check("credential removal enforces an identity guard (inode and content) and durable parent sync", () => {
    // identity guard: a concurrent swap after validation is refused. On inode-
    // reusing filesystems the recreated file can land on the same dev/inode, so
    // the guard also fingerprints content — either detector must refuse, and
    // the swapped-in credential must survive.
    const L = freshEnv();
    login(L, KEY);
    assert.throws(
      () => removeOwnedFile(L.credentialsPath, L.root, 0o600, { __beforeUnlink: () => { fs.unlinkSync(L.credentialsPath); fs.writeFileSync(L.credentialsPath, JSON.stringify({ api_key: KEY2 }), { mode: 0o600 }); } }),
      /identity changed/
    );
    assert.ok(fs.existsSync(L.credentialsPath), "the swapped-in credential was NOT removed");
    assert.ok(fs.readFileSync(L.credentialsPath, "utf8").includes(KEY2), "swapped content intact");

    // Mode-only drift during the seam (bytes preserved, chmod 0600→0644): the
    // reopened descriptor is fully revalidated, so the drift refuses and the
    // now-exposed file is preserved for review, never silently deleted.
    const L3 = freshEnv();
    login(L3, KEY);
    const bytesBefore = fs.readFileSync(L3.credentialsPath, "utf8");
    assert.throws(
      () => removeOwnedFile(L3.credentialsPath, L3.root, 0o600, { __beforeUnlink: () => fs.chmodSync(L3.credentialsPath, 0o644) }),
      /unexpected mode/
    );
    assert.ok(fs.existsSync(L3.credentialsPath), "mode-drifted credential preserved");
    assert.strictEqual(fs.readFileSync(L3.credentialsPath, "utf8"), bytesBefore, "bytes untouched");

    // Same-content replacement during the seam (unlink + recreate identical
    // bytes and mode): dev/inode may be reused, bytes match — the ctime binding
    // still detects the recreation and refuses; the replacement is preserved.
    const L4 = freshEnv();
    login(L4, KEY);
    const sameBytes = fs.readFileSync(L4.credentialsPath);
    assert.throws(
      () =>
        removeOwnedFile(L4.credentialsPath, L4.root, 0o600, {
          __beforeUnlink: () => {
            fs.unlinkSync(L4.credentialsPath);
            fs.writeFileSync(L4.credentialsPath, sameBytes, { mode: 0o600 });
          },
        }),
      /identity changed/
    );
    assert.ok(fs.existsSync(L4.credentialsPath), "same-content replacement preserved");
    // durability: a failed parent fsync surfaces a typed DurabilityError
    const L2 = freshEnv();
    login(L2, KEY);
    assert.throws(() => removeOwnedFile(L2.credentialsPath, L2.root, 0o600, { __failParentFsync: true }), DurabilityError);
  });

  console.log(`\ncredentials-consent: ${passed} checks passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
