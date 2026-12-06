// Preflight tracked/ignored gate + local-exclude + recheck proofs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { assertUntrackedAndIgnored, isTracked, isIgnored, addLocalExclude, removeLocalExclude } from "./preflight.ts";
import { resolveMainCheckoutSettings } from "./resolve-settings-path.ts";

function git(args: string[], cwd: string) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}
let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-preflight-"));
try {
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  git(["init", "-q", "-b", "trunk"], repo);
  git(["config", "user.email", "t@t"], repo);
  git(["config", "user.name", "t"], repo);
  // Isolate from the machine's global git excludes (a Claude Code user may
  // globally ignore .claude/settings.local.json) so this test controls ignores.
  const emptyExcludes = path.join(tmp, "empty-excludes");
  fs.writeFileSync(emptyExcludes, "");
  git(["config", "core.excludesFile", emptyExcludes], repo);
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(["add", "."], repo);
  git(["commit", "-q", "-m", "init"], repo);

  const rel = ".claude/settings.local.json";
  const target = path.join(repo, rel);
  fs.mkdirSync(path.dirname(target));

  check("refuses when not ignored (no ignore rule yet)", () => {
    assert.strictEqual(isIgnored(target, repo), false);
    let threw = false;
    try {
      assertUntrackedAndIgnored(target, repo);
    } catch (e: any) {
      threw = /non-ignored/.test(e.message);
    }
    assert.ok(threw);
  });

  check("addLocalExclude makes it ignored without touching shared .gitignore", () => {
    const r = resolveMainCheckoutSettings(repo);
    const res = addLocalExclude(r.excludePath, rel);
    assert.ok(res.added);
    assert.strictEqual(isIgnored(target, repo), true);
    assert.ok(!fs.existsSync(path.join(repo, ".gitignore")), "must not create/modify a shared .gitignore");
    // idempotent
    assert.strictEqual(addLocalExclude(r.excludePath, rel).added, false);
  });

  check("passes when untracked and ignored", () => {
    fs.writeFileSync(target, "{}");
    assert.strictEqual(isTracked(target, repo), false);
    assert.strictEqual(isIgnored(target, repo), true);
    assertUntrackedAndIgnored(target, repo); // no throw
  });

  check("recheck (TOCTOU) catches a file that becomes tracked", () => {
    // force-add despite ignore, simulating drift between initial check and rename
    git(["add", "-f", rel], repo);
    assert.strictEqual(isTracked(target, repo), true);
    let threw = false;
    try {
      assertUntrackedAndIgnored(target, repo);
    } catch (e: any) {
      threw = /Git-tracked/.test(e.message);
    }
    assert.ok(threw, "recheck must refuse once tracked");
  });

  check("addLocalExclude is idempotent and returns an ownership fingerprint", () => {
    const r = resolveMainCheckoutSettings(repo);
    const again = addLocalExclude(r.excludePath, rel);
    assert.strictEqual(again.added, false);
    assert.ok(again.contentFingerprint.startsWith("sha256:"));
  });

  check("removeLocalExclude removes an unchanged owned entry", () => {
    const r = resolveMainCheckoutSettings(repo);
    const own = addLocalExclude(r.excludePath, "some/other-entry");
    assert.ok(own.added);
    const res = removeLocalExclude(r.excludePath, "some/other-entry", own.contentFingerprint);
    assert.strictEqual(res.removed, true);
    assert.ok(!fs.readFileSync(r.excludePath, "utf8").includes("some/other-entry"));
  });

  check("removeLocalExclude preserves a user-changed exclude file", () => {
    const r = resolveMainCheckoutSettings(repo);
    const own = addLocalExclude(r.excludePath, "third/entry");
    fs.appendFileSync(r.excludePath, "user-added-line\n"); // user edits the file
    const res = removeLocalExclude(r.excludePath, "third/entry", own.contentFingerprint);
    assert.strictEqual(res.removed, false);
    assert.ok(res.reason && /changed/.test(res.reason));
    assert.ok(fs.readFileSync(r.excludePath, "utf8").includes("third/entry"), "owned entry preserved");
  });

  console.log(`\npreflight: ${passed}/7 passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
