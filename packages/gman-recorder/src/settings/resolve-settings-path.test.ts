// Real main-checkout + linked-worktree resolver proof.
// Builds a throwaway git repo with a linked worktree and asserts that resolving
// from both the main checkout and the linked worktree returns the same
// main-checkout .claude/settings.local.json.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { resolveMainCheckoutSettings, assertAbsolute } from "./resolve-settings-path.ts";

function git(args: string[], cwd: string) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-resolve-"));
try {
  const main = path.join(tmp, "main");
  fs.mkdirSync(main);
  git(["init", "-q", "-b", "trunk"], main);
  git(["config", "user.email", "t@t"], main);
  git(["config", "user.name", "t"], main);
  fs.writeFileSync(path.join(main, "README.md"), "x\n");
  git(["add", "."], main);
  git(["commit", "-q", "-m", "init"], main);

  // linked worktree (its `.git` is a file, not a dir)
  const wt = path.join(tmp, "wt");
  git(["worktree", "add", "-q", wt], main);
  assert.ok(fs.statSync(path.join(wt, ".git")).isFile(), "linked worktree .git should be a file");

  const realMain = fs.realpathSync(main);
  const expected = path.join(realMain, ".claude", "settings.local.json");

  check("resolves from the main checkout", () => {
    const r = resolveMainCheckoutSettings(main);
    assert.strictEqual(r.mainWorktreeRoot, realMain);
    assert.strictEqual(r.settingsLocalPath, expected); // exact absolute path; not realpath'd (.claude may not exist yet)
    assertAbsolute(r.settingsLocalPath);
  });

  check("resolves from a linked worktree to the main checkout file (not the worktree)", () => {
    const r = resolveMainCheckoutSettings(wt);
    assert.strictEqual(r.mainWorktreeRoot, realMain); // Main, never the linked worktree
    assert.notStrictEqual(r.mainWorktreeRoot, fs.realpathSync(wt));
    assert.strictEqual(r.settingsLocalPath, expected);
  });

  check("main and linked-worktree resolution agree on the same file", () => {
    assert.strictEqual(
      resolveMainCheckoutSettings(main).settingsLocalPath,
      resolveMainCheckoutSettings(wt).settingsLocalPath
    );
  });

  check("exclude path resolves via plumbing to the main common dir", () => {
    const r = resolveMainCheckoutSettings(wt);
    assertAbsolute(r.excludePath);
    assert.ok(r.excludePath.endsWith(path.join("info", "exclude")));
    assert.strictEqual(fs.realpathSync(path.dirname(path.dirname(r.excludePath))), r.gitCommonDir);
  });

  check("throws outside a work tree", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gman-nogit-"));
    let threw = false;
    try {
      resolveMainCheckoutSettings(outside);
    } catch {
      threw = true;
    }
    fs.rmSync(outside, { recursive: true, force: true });
    assert.ok(threw, "should throw when not in a work tree");
  });

  console.log(`\nresolve-settings-path: ${passed}/5 passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
