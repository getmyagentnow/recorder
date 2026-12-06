// Worktree-correct resolution of the Claude Code
// local-project settings file the recorder may write a secret header into.
//
// Claude Code resolves local settings through worktrees to the main checkout's
// repository-root `.claude/settings.local.json` (one local file covers the
// linked worktrees). In a linked worktree, `git rev-parse --show-toplevel`
// returns the *linked* worktree root — the wrong file. So we resolve via Git
// plumbing and treat `--git-common-dir` as the common metadata directory (not a
// checkout root), then derive and verify the main-checkout working root from it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

export interface ResolvedSettings {
  mainWorktreeRoot: string; // absolute
  settingsLocalPath: string; // <mainRoot>/.claude/settings.local.json (absolute)
  gitCommonDir: string; // absolute common metadata dir
  excludePath: string; // absolute; `git rev-parse --git-path info/exclude`
}

/**
 * Resolve the main-checkout `.claude/settings.local.json` from any cwd inside a
 * repository (including a linked worktree). Throws if not in a Git work tree or
 * if the derived main root cannot be verified.
 */
export function resolveMainCheckoutSettings(cwd: string = process.cwd()): ResolvedSettings {
  // Must be inside a work tree (not bare, not outside a repo).
  const inWorkTree = git(["rev-parse", "--is-inside-work-tree"], cwd);
  if (inWorkTree !== "true") throw new Error("not inside a Git work tree");

  // Common metadata dir (absolute). This is `<main>/.git` (or a custom gitdir),
  // Not the checkout root — derive the working root from it.
  const gitCommonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);

  // The main worktree working root is the parent of the common `.git` dir for a
  // standard repository. Derive, then verify the derivation before trusting it.
  // Compare via realpath so filesystem symlinks (e.g. macOS /var -> /private/var)
  // don't cause a false mismatch.
  const derivedRoot = path.dirname(gitCommonDir);
  if (!fs.existsSync(derivedRoot)) {
    throw new Error(`derived main-checkout root does not exist (${derivedRoot}); refusing to guess`);
  }
  const real = (p: string) => fs.realpathSync(p);
  const verifyToplevel = git(["-C", derivedRoot, "rev-parse", "--path-format=absolute", "--show-toplevel"], derivedRoot);
  const verifyCommon = git(["-C", derivedRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"], derivedRoot);
  if (real(verifyToplevel) !== real(derivedRoot) || real(verifyCommon) !== real(gitCommonDir)) {
    throw new Error(
      `could not verify main-checkout root from git-common-dir (${gitCommonDir}); refusing to guess the settings location`
    );
  }
  const mainWorktreeRoot = real(derivedRoot);

  // Exclude path via plumbing (in a linked worktree `.git` is a file, so never
  // hardcode `<root>/.git/info/exclude`). Resolve relative to the main root so
  // the local exclusion applies to the main checkout's index.
  const excludePath = path.resolve(mainWorktreeRoot, git(["-C", mainWorktreeRoot, "rev-parse", "--git-path", "info/exclude"], mainWorktreeRoot));

  return {
    mainWorktreeRoot,
    settingsLocalPath: path.join(mainWorktreeRoot, ".claude", "settings.local.json"),
    gitCommonDir: real(gitCommonDir),
    excludePath,
  };
}

/** Best-effort sanity check that a path is absolute (never a literal `~`). */
export function assertAbsolute(p: string): string {
  if (!path.isAbsolute(p) || p.includes("~")) throw new Error(`expected an absolute path, got: ${p}`);
  return p;
}
