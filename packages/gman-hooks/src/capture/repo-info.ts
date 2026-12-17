// The git repository and branch a session started in, read from the files in
// .git (no git process, no network) and turned into a session.repo value.
//
// `id` and `branch_id` are HMAC-SHA256 under a key that never leaves this
// machine, so a server that sees them can group sessions by repository but
// can't test guesses like "github.com/acme/api" against them. `name` and
// `branch` are the plain values; the delivery worker removes them before any
// sink that isn't on this machine unless GMAN_PLAIN_REPO_NAMES=1.
//
// The key is per machine by default (~/.gman/state/repo-key, created on first
// use), so the same repository gets a different id on each machine. To group
// across machines or CI runners, set the same GMAN_REPO_HASH_KEY everywhere
// (16 characters or more; a shorter one is rejected and reported by doctor).

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { containsSecret, type RepoRef } from "@gman-ai/activity-core";

const MAX_DEPTH = 64;
const MAX_HEAD_BYTES = 4096;
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_NAME = 128;
const MIN_ENV_KEY = 16;

export interface GitFacts {
  /** Normalized remote, e.g. github.com/acme/api. Absent when the repository has no remote. */
  remote?: string;
  /** The working tree's top directory. */
  root: string;
  /** Current branch; absent when HEAD is detached. */
  branch?: string;
}

function readSmall(file: string, max: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** Find the git dir for `start`, following `.git` files (worktrees, submodules). */
function locate(start: string): { gitDir: string; commonDir: string; root: string } | undefined {
  let dir = path.resolve(start);
  for (let i = 0; i < MAX_DEPTH; i++) {
    const dotGit = path.join(dir, ".git");
    let st: fs.Stats | undefined;
    try { st = fs.statSync(dotGit); } catch { st = undefined; }
    if (st?.isDirectory()) return { gitDir: dotGit, commonDir: dotGit, root: dir };
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(dotGit, MAX_HEAD_BYTES) ?? "");
      if (!m) return undefined;
      const gitDir = path.resolve(dir, m[1]);
      const common = readSmall(path.join(gitDir, "commondir"), MAX_HEAD_BYTES)?.trim();
      return { gitDir, commonDir: common ? path.resolve(gitDir, common) : gitDir, root: dir };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/** First `url` of remote "origin", else of the first remote listed. */
function remoteUrl(config: string): string | undefined {
  let section: string | undefined;
  const urls: Array<[string, string]> = [];
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#") || line.startsWith(";") || line === "") continue;
    const sec = /^\[\s*remote\s+"([^"]+)"\s*\]$/.exec(line);
    if (sec) { section = sec[1]; continue; }
    if (line.startsWith("[")) { section = undefined; continue; }
    if (section === undefined) continue;
    const kv = /^url\s*=\s*(.+)$/i.exec(line);
    if (kv) urls.push([section, kv[1].replace(/^"(.*)"$/, "$1").trim()]);
  }
  return (urls.find(([s]) => s === "origin") ?? urls[0])?.[1];
}

/**
 * host/owner/repo with credentials, port, scheme, query and ".git" removed.
 * A local-path remote becomes its last path segment.
 */
export function normalizeRemote(url: string): string | undefined {
  const u = url.trim();
  if (!u) return undefined;
  const clean = (host: string, p: string): string | undefined => {
    const h = host.toLowerCase().replace(/^.*@/, "").replace(/:\d+$/, "");
    const rest = p.replace(/[?#].*$/, "").replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    return h && rest ? `${h}/${rest}` : undefined;
  };
  // scheme://[user[:pass]@]host[:port]/path
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/]*)(\/.*)?$/i.exec(u);
  if (m) {
    if (/^file:/i.test(u)) return path.posix.basename((m[2] ?? "").replace(/\/+$/, "")).replace(/\.git$/i, "") || undefined;
    return clean(m[1], m[2] ?? "");
  }
  // scp-like [user@]host:path (not a Windows drive letter)
  const scp = /^([^/:]+):(?!\/\/)(.+)$/.exec(u);
  if (scp && !/^[A-Za-z]$/.test(scp[1])) return clean(scp[1], scp[2]);
  // a path on disk
  return path.basename(u.replace(/[\\/]+$/, "")).replace(/\.git$/i, "") || undefined;
}

/** Read repository facts for `cwd`. Never throws; undefined when cwd isn't in a git work tree. */
export function readGitFacts(cwd: string): GitFacts | undefined {
  try {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return undefined;
    const loc = locate(cwd);
    if (!loc) return undefined;
    const head = readSmall(path.join(loc.gitDir, "HEAD"), MAX_HEAD_BYTES)?.trim();
    const ref = head ? /^ref:\s*refs\/heads\/(.+)$/.exec(head) : null;
    const config = readSmall(path.join(loc.commonDir, "config"), MAX_CONFIG_BYTES);
    const url = config ? remoteUrl(config) : undefined;
    const remote = url ? normalizeRemote(url) : undefined;
    return { root: loc.root, ...(remote ? { remote } : {}), ...(ref ? { branch: ref[1] } : {}) };
  } catch {
    return undefined;
  }
}

export interface RepoPaths {
  /** Top directory of the work tree. */
  root: string;
  /** For a path not under root: its path inside the same repository, reached by a symlink or in another worktree. */
  inRepo: (abs: string) => string | undefined;
}

const real = (p: string): string | undefined => {
  try { return fs.realpathSync(p); } catch { return undefined; }
};

/** The git work tree containing `cwd`, or undefined. Never throws. */
export function repoPaths(cwd: string): RepoPaths | undefined {
  try {
    const here = path.isAbsolute(cwd) ? locate(cwd) : undefined;
    if (!here) return undefined;
    const common = real(here.commonDir);
    return {
      root: here.root,
      inRepo: (abs) => {
        let dir = abs; // may itself be the link, or another worktree
        let at = real(dir);
        for (let i = 0; at === undefined && i < MAX_DEPTH; i++) at = real((dir = path.dirname(dir)));
        const there = at === undefined ? undefined : locate(at);
        if (!there || common === undefined || real(there.commonDir) !== common) return undefined;
        return "/" + path.relative(there.root, path.join(at!, path.relative(dir, abs)));
      },
    };
  } catch {
    return undefined;
  }
}

/** Why no key is available. Only a key the user set and got wrong is reported; a write failure just retries. */
export type RepoKeyProblem = "env_key_too_short";

/** A GMAN_REPO_HASH_KEY that is set but too short to be a key. */
export function repoKeyProblem(env: NodeJS.ProcessEnv): RepoKeyProblem | undefined {
  const v = env.GMAN_REPO_HASH_KEY;
  return typeof v === "string" && v.length > 0 && v.length < MIN_ENV_KEY ? "env_key_too_short" : undefined;
}

function readKeyFile(file: string): Buffer | undefined {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(text) ? Buffer.from(text, "hex") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The key for repository ids: GMAN_REPO_HASH_KEY when set, else this machine's key
 * in <stateDir>/repo-key, created on first use. The new key is written in full to a
 * temporary file and then linked into place, so the key file is never seen half
 * written; an empty or malformed key file (from a crash, or edited by hand) is
 * replaced. A GMAN_REPO_HASH_KEY that is too short is rejected: no key, no ids.
 */
export function loadRepoKey(stateDir: string, env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  if (repoKeyProblem(env)) return undefined;
  const fromEnv = env.GMAN_REPO_HASH_KEY;
  if (typeof fromEnv === "string" && fromEnv.length > 0) return Buffer.from(fromEnv, "utf8");
  const file = path.join(stateDir, "repo-key");
  const existing = readKeyFile(file);
  if (existing) return existing;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, crypto.randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
    try {
      fs.linkSync(tmp, file); // fails if any file is there, valid or not
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // Another process may have just created a good key; keep it. Otherwise replace the bad file.
      if (!readKeyFile(file)) fs.renameSync(tmp, file);
    }
  } catch {
    /* fall through: whatever is on disk now decides */
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed or never written */ }
  }
  return readKeyFile(file);
}

const mac = (key: Buffer, domain: string, value: string): string =>
  crypto.createHmac("sha256", key).update(`${domain}\u0000${value}`).digest("hex").slice(0, 32);

const plain = (s: string | undefined): string | undefined =>
  s !== undefined && s.length > 0 && s.length <= MAX_NAME && !containsSecret(s) && !/[\u0000-\u001f]/.test(s) ? s : undefined;

/** session.repo for the given facts. The repository identity is its remote, or its root path when it has none. */
export function repoRef(facts: GitFacts, key: Buffer): RepoRef {
  const identity = facts.remote ? `remote:${facts.remote}` : `path:${facts.root}`;
  const name = plain(facts.remote ?? path.basename(facts.root));
  const branch = plain(facts.branch);
  return {
    id: mac(key, "gman.repo.v1", identity),
    ...(facts.branch ? { branch_id: mac(key, "gman.branch.v1", `${identity}\u0000${facts.branch}`) } : {}),
    ...(name ? { name } : {}),
    ...(branch ? { branch } : {}),
  };
}

/**
 * A resolver for the finality engine: cwd -> session.repo, or undefined. The key is
 * loaded on first use and kept once loaded; a failed load is retried next time.
 */
export function makeRepoResolver(stateDir: string, env: NodeJS.ProcessEnv = process.env): (cwd: string) => RepoRef | undefined {
  let key: Buffer | undefined;
  return (cwd) => {
    const facts = readGitFacts(cwd);
    if (!facts) return undefined;
    key ??= loadRepoKey(stateDir, env);
    return key ? repoRef(facts, key) : undefined;
  };
}
