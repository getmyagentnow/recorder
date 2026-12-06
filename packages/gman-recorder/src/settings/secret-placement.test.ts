// Placement transaction proofs: interrupt at every boundary,
// converge from durable files only, restore prior settings+receiver together,
// and never leak a secret into journals/markers/errors/output.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { placeOtlpSecret, recoverPlacement, ownsInstalledHeader, fingerprint, PlacementInterrupted, PlacementRecoveryError, PlacementCleanupError, __setGetuidForTest, type Phase } from "./secret-placement.ts";
import { resolveMainCheckoutSettings } from "./resolve-settings-path.ts";
import { addLocalExclude } from "./preflight.ts";

const NEW = "NEWSECRET_VAL";
const PRIOR = "PRIORSECRET_VAL";
function git(a: string[], cwd: string) {
  execFileSync("git", a, { cwd, stdio: "ignore" });
}
let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-place-"));
let n = 0;
/** Fresh repo + gmanHome; optionally seed prior settings + prior receiver. */
function setup(withPrior: boolean) {
  const base = path.join(root, `c${n++}`);
  const repo = path.join(base, "repo");
  const gmanHome = path.join(base, "gman");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(gmanHome, { recursive: true, mode: 0o700 });
  git(["init", "-q", "-b", "trunk"], repo);
  git(["config", "user.email", "t@t"], repo);
  git(["config", "user.name", "t"], repo);
  const empty = path.join(base, "empty");
  fs.writeFileSync(empty, "");
  git(["config", "core.excludesFile", empty], repo);
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(["add", "."], repo);
  git(["commit", "-q", "-m", "init"], repo);
  const r = resolveMainCheckoutSettings(repo);
  addLocalExclude(r.excludePath, ".claude/settings.local.json");
  const settingsPath = r.settingsLocalPath;
  const receiverPath = path.join(gmanHome, "state", "otlp-secret.json");
  const journalPath = path.join(gmanHome, "state", "placement-journal.json");
  const commitPath = path.join(gmanHome, "state", "placement-commit.json");
  if (withPrior) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, env: { OTHER: "keep" } }, null, 2) + "\n", { mode: 0o600 });
    fs.mkdirSync(path.dirname(receiverPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(receiverPath, JSON.stringify({ header_key: "OTEL_EXPORTER_OTLP_HEADERS", secret: PRIOR }) + "\n", { mode: 0o600 });
  }
  return { repo, gmanHome, settingsPath, receiverPath, journalPath, commitPath };
}
const readJson = (p: string) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null);
const headerOf = (p: string) => readJson(p)?.env?.OTEL_EXPORTER_OTLP_HEADERS ?? null;
const receiverSecret = (p: string) => readJson(p)?.secret ?? null;

try {
  check("happy path (no prior): commits; journal+backups gone; fingerprint carries no plaintext", () => {
    const s = setup(false);
    const res = placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo });
    assert.strictEqual(headerOf(s.settingsPath), `x-gman-local-secret=${NEW}`);
    assert.strictEqual(receiverSecret(s.receiverPath), NEW);
    assert.ok(fs.existsSync(s.commitPath), "commit marker written");
    assert.ok(!fs.existsSync(s.journalPath), "journal cleaned");
    assert.ok(!JSON.stringify(res).includes(NEW), "result carries no plaintext");
    assert.strictEqual(res.settingsFingerprint, fingerprint(`x-gman-local-secret=${NEW}`));
  });

  check("preserves unrelated settings keys (with prior)", () => {
    const s = setup(true);
    placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo });
    const doc = readJson(s.settingsPath);
    assert.deepStrictEqual(doc.permissions, { allow: ["Bash(ls)"] });
    assert.strictEqual(doc.env.OTHER, "keep");
    assert.strictEqual(doc.env.OTEL_EXPORTER_OTLP_HEADERS, `x-gman-local-secret=${NEW}`);
  });

  // Interrupt at each boundary, then converge from durable files only.
  const forward: Phase[] = ["receiver_written", "header_written", "validated", "committed"];
  for (const stop of ["staged", ...forward] as Phase[]) {
    check(`interrupt after '${stop}' → recover converges from durable files`, () => {
      const s = setup(true);
      assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo, __stopAfter: stop }), PlacementInterrupted);
      const outcome = recoverPlacement(s.gmanHome, s.repo);
      // journal + backups must be gone after convergence
      assert.ok(!fs.existsSync(s.journalPath), "journal cleared after recovery");
      if (stop === "staged") {
        assert.strictEqual(outcome, "rolled_back");
        assert.strictEqual(headerOf(s.settingsPath), null, "our header not present (rolled back)");
        assert.strictEqual(receiverSecret(s.receiverPath), PRIOR, "prior receiver restored");
      } else {
        assert.ok(outcome === "rolled_forward" || outcome === "committed", `forward from '${stop}', got ${outcome}`);
        assert.strictEqual(headerOf(s.settingsPath), `x-gman-local-secret=${NEW}`, "header committed");
        assert.strictEqual(receiverSecret(s.receiverPath), NEW, "receiver committed");
        assert.ok(fs.existsSync(s.commitPath), "commit marker present");
      }
    });
  }

  check("post-write validation failure → prior settings and receiver restored together; no secret in error", () => {
    const s = setup(true);
    let err: any;
    try {
      placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo, __failPostCheck: true });
    } catch (e) {
      err = e;
    }
    assert.ok(err && !/NEWSECRET|PRIORSECRET/.test(String(err.message)), "error carries no secret");
    assert.strictEqual(headerOf(s.settingsPath), null, "prior settings restored (our header gone)");
    assert.strictEqual(readJson(s.settingsPath).env.OTHER, "keep", "prior unrelated key intact");
    assert.strictEqual(receiverSecret(s.receiverPath), PRIOR, "prior receiver restored together");
    assert.ok(!fs.existsSync(s.journalPath) && !fs.existsSync(s.commitPath), "no leftover transaction state");
  });

  check("interrupt during rollback → recover completes the rollback (both restored)", () => {
    const s = setup(true);
    assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo, __failPostCheck: true, __failDuringRollback: "receiver" }), PlacementInterrupted);
    // receiver rollback was interrupted; journal says rolling_back
    assert.strictEqual(readJson(s.journalPath).phase, "rolling_back");
    const outcome = recoverPlacement(s.gmanHome, s.repo);
    assert.strictEqual(outcome, "rolled_back");
    assert.strictEqual(headerOf(s.settingsPath), null);
    assert.strictEqual(receiverSecret(s.receiverPath), PRIOR, "prior receiver restored on recovery");
    assert.ok(!fs.existsSync(s.journalPath));
  });

  check("no secret in journal or commit marker (durable files)", () => {
    const s = setup(true);
    // staged journal
    assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo, __stopAfter: "committed" }), PlacementInterrupted);
    const journal = fs.readFileSync(s.journalPath, "utf8");
    const marker = fs.readFileSync(s.commitPath, "utf8");
    assert.ok(!journal.includes(NEW) && !journal.includes(PRIOR), "journal has no secret");
    assert.ok(!marker.includes(NEW) && !marker.includes(PRIOR), "commit marker has no secret");
    assert.ok(journal.includes("new_settings_fingerprint"), "journal carries a fingerprint");
    recoverPlacement(s.gmanHome, s.repo);
  });

  check("happy path verifiably removes both secret-bearing backups", () => {
    const s = setup(true);
    placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo });
    const stateDir = path.dirname(s.journalPath);
    assert.ok(!fs.existsSync(path.join(stateDir, ".placement-settings.bak")), "settings backup removed");
    assert.ok(!fs.existsSync(path.join(stateDir, ".placement-receiver.bak")), "receiver backup removed");
  });

  check("start refuses when an unresolved journal exists (run recover first)", () => {
    const s = setup(true);
    const stateDir = path.dirname(s.journalPath);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(s.journalPath, JSON.stringify({ phase: "staged", prior_settings_present: false, prior_receiver_present: false }), { mode: 0o600 });
    assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo }), /unresolved placement transaction/);
    assert.ok(fs.existsSync(s.journalPath), "recovery artifact not overwritten");
  });

  check("start refuses when an unresolved fixed-name backup is present", () => {
    const s = setup(true);
    const stateDir = path.dirname(s.journalPath);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, ".placement-settings.bak"), "{}", { mode: 0o600 });
    assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo }), /unresolved placement backup/);
  });

  check("recover rejects a schema-invalid journal and retains it", () => {
    const s = setup(true);
    const stateDir = path.dirname(s.journalPath);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(s.journalPath, JSON.stringify({ phase: "bogus", prior_settings_present: true, prior_receiver_present: true }), { mode: 0o600 });
    assert.throws(() => recoverPlacement(s.gmanHome, s.repo), PlacementRecoveryError);
    assert.ok(fs.existsSync(s.journalPath), "corrupt journal retained for manual review");
  });

  check("recover rejects a journal with unsafe mode and retains it", () => {
    const s = setup(true);
    const stateDir = path.dirname(s.journalPath);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(s.journalPath, JSON.stringify({ phase: "staged", prior_settings_present: false, prior_receiver_present: false }), { mode: 0o644 });
    assert.throws(() => recoverPlacement(s.gmanHome, s.repo), /unexpected mode/);
    assert.ok(fs.existsSync(s.journalPath), "unsafe journal retained");
  });

  check("cleanup that cannot verifiably remove a secret-bearing artifact → PlacementCleanupError", () => {
    const s = setup(true);
    assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo, __stopAfter: "committed" }), PlacementInterrupted);
    const stateDir = path.dirname(s.journalPath);
    fs.chmodSync(stateDir, 0o500); // directory entries can no longer be unlinked
    let err: any;
    try {
      recoverPlacement(s.gmanHome, s.repo);
    } catch (e) {
      err = e;
    } finally {
      fs.chmodSync(stateDir, 0o700); // restore for teardown
    }
    assert.ok(err instanceof PlacementCleanupError, "typed cleanup error");
    assert.ok(fs.existsSync(err.retained), "the un-removable artifact is named and retained");
  });

  check("pre-read: refuses a symlinked settings file without following/reading it", () => {
    const s = setup(false);
    fs.mkdirSync(path.dirname(s.settingsPath), { recursive: true, mode: 0o700 });
    const decoy = path.join(s.repo, "decoy.json");
    fs.writeFileSync(decoy, JSON.stringify({ do_not_read: true }));
    fs.symlinkSync(decoy, s.settingsPath);
    assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo }), PlacementRecoveryError);
    assert.ok(fs.lstatSync(s.settingsPath).isSymbolicLink(), "symlink untouched");
    assert.ok(!fs.existsSync(s.receiverPath) && !fs.existsSync(s.journalPath), "no bytes consumed / nothing written");
  });

  check("pre-read: refuses an unsafe-mode (0644) settings file before reading", () => {
    const s = setup(false);
    fs.mkdirSync(path.dirname(s.settingsPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(s.settingsPath, JSON.stringify({ do_not_read: true }), { mode: 0o644 });
    assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo }), /unexpected mode/);
    assert.ok(!fs.existsSync(s.receiverPath) && !fs.existsSync(s.journalPath), "nothing written");
  });

  check("pre-read: refuses a wrong-owner settings file before reading (uid seam)", () => {
    const s = setup(false);
    fs.mkdirSync(path.dirname(s.settingsPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(s.settingsPath, JSON.stringify({ do_not_read: true }), { mode: 0o600 });
    const realuid = process.getuid ? process.getuid() : 0;
    __setGetuidForTest(() => realuid + 1);
    try {
      assert.throws(() => placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo }), /not owned by current user/);
    } finally {
      __setGetuidForTest(null);
    }
    assert.ok(!fs.existsSync(s.receiverPath) && !fs.existsSync(s.journalPath), "nothing written");
  });

  check("ownership fingerprint: user-modified header is not ours", () => {
    const s = setup(false);
    const res = placeOtlpSecret({ gmanHome: s.gmanHome, secret: NEW, cwd: s.repo });
    assert.strictEqual(ownsInstalledHeader(s.settingsPath, res.settingsFingerprint), true);
    const doc = readJson(s.settingsPath);
    doc.env.OTEL_EXPORTER_OTLP_HEADERS = "x-gman-local-secret=USER-CHANGED";
    fs.writeFileSync(s.settingsPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
    assert.strictEqual(ownsInstalledHeader(s.settingsPath, res.settingsFingerprint), false);
  });

  console.log(`\nsecret-placement: ${passed} checks passed`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
