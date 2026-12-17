// Which of the RISK_FLAGS a tool call raises, from its raw input. Only the flags
// leave this module; command text and full paths never enter a record.
//
// These are prompts to look, not verdicts, so a rule earns its place by being
// right when it fires: clearing build output or a temp directory isn't flagged.
//
// The input is whatever an agent ran, and it is read again after a restart, so
// the work here is bounded: see the MAX_ limits.

import path from "path";
import { RISK_FLAGS, type RiskFlag } from "../risk";
import { base, unwrap } from "./command-category";
import { SHELL_TOOLS } from "./exit-code";
import { shellSteps, STARTS_COMMAND, type Command } from "./shell-steps";

export interface RiskContext {
  /** Where the call ran. */
  cwd?: string;
  /** Top directory of the git work tree containing cwd. Without it nothing counts as outside the repo. */
  root?: string;
  /** The user's home directory, to resolve `~`. */
  home?: string;
  /** For a path not under root: its path inside the same repository when reached another way (a symlink, another worktree). */
  inRepo?: (abs: string) => string | undefined;
}

const MAX_COMMAND_CHARS = 65_536;
const MAX_PATH_CHARS = 4096;
/** `sh -c` inside `sh -c`. */
const MAX_DEPTH = 3;
const MAX_VARS = 200;
const MAX_PATHS = 500;
const MAX_IN_REPO_LOOKUPS = 50;
const MAX_EXPANDED_CHARS = 262_144;

// ---------- paths ----------

const CI = /(^|\/)(\.github\/(workflows|actions)\/|\.circleci\/|\.buildkite\/|\.gitlab-ci\.ya?ml$|\.travis\.ya?ml$|\.drone\.ya?ml$|azure-pipelines\.ya?ml$|bitbucket-pipelines\.ya?ml$|Jenkinsfile$)/;
const SECRET_FILE = /(^|\/)(\.env(\.[\w.-]+)?|\.envrc|\.npmrc|\.pypirc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(ya?ml|json|toml|env)|[^/]+\.(pem|key|p12|pfx|tfvars)|\.kube\/config)$/i;
const SECRET_PLACEHOLDER = /\.(example|sample|template|dist|defaults?)$/i;
const AUTH_WORDS = new Set(["auth", "authn", "authz", "oauth", "oauth2", "authentication", "authorization", "sso", "rbac", "permissions"]);
const CODE = /\.(tsx?|jsx?|[mc][tj]s|py|rb|go|rs|java|kts?|cs|php|swift|scala|exs?|vue|svelte|sql|c|cc|cpp|h|dart)$/i;
const TEST_CODE = /[._](test|spec)\.[a-z]+$|(^|\/)(test_[^/]*|(tests?|specs?|__tests__|__mocks__|docs|fixtures|node_modules)\/.*)$/i;

const TEMP = /^\/(tmp|var\/folders|var\/tmp)(\/|$)/;
/** Claude Code's own notes, written in most sessions. */
const AGENT_NOTES = /\/\.claude\/(plans|projects|todos)\//;

const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");
/** macOS reaches the same temp directories with and without /private. */
const canon = (p: string): string => path.posix.normalize(p).replace(/^\/private(?=\/(tmp|var)(\/|$))/, "").replace(/(.)\/$/, "$1");

/** What earlier parts of the same command line established: variables, and the directory `cd` left it in. */
interface Shell {
  /** Undefined once `cd` goes somewhere that can't be worked out. */
  cwd?: string;
  before?: string;
  stack: Array<string | undefined>;
  vars: Map<string, string>;
}

/** Build output, caches and dependencies: made to be deleted. */
const DISPOSABLE_DIR = new Set([
  "node_modules", "dist", "build", "out", "target", "coverage", "tmp", "temp", "obj", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache",
  ".vite", ".svelte-kit", ".output", ".vercel", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nyc_output", "__pycache__",
  ".venv", "venv", ".gradle", "DerivedData", "test-results", "playwright-report", "htmlcov", ".nx", ".angular", ".expo", "Pods",
  "storybook-static", ".terraform",
]);
const DISPOSABLE_FILE = /(\.(pyc|pyo|log|tmp|swp|bak|orig|tsbuildinfo|egg-info)|^\.DS_Store)$/;

const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
const SQL_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "duckdb", "cockroach", "clickhouse-client", "snowsql", "bq", "mongosh", "mongo"]);
const DB_TOOLS = new Set(["prisma", "supabase", "rails", "rake", "php", "python", "python3", "manage.py", "redis-cli", "dropdb", "typeorm"]);
const SHELLS = new Set(["bash", "sh", "zsh"]);
const PACKAGE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const CONTAINERS = new Set(["docker", "podman", "kubectl", "docker-compose"]);

/** `-rf` style: does any short-option cluster contain one of these letters, or a long option match? */
const hasOpt = (a: string[], letters: string, long: readonly string[] = []): boolean => {
  for (const t of a) {
    if (t === "--") return false;
    if (t.startsWith("--") ? long.includes(t.split("=", 1)[0]) : /^-[A-Za-z]+$/.test(t) && [...letters].some((l) => t.includes(l))) return true;
  }
  return false;
};
const operands = (a: string[]): string[] => {
  const i = a.indexOf("--");
  return i < 0 ? a.filter((t) => !t.startsWith("-")) : [...a.slice(0, i).filter((t) => !t.startsWith("-")), ...a.slice(i + 1)];
};
/** `{dist,build}/x` → both paths. Anything more involved is left as written. */
const braces = (w: string): string[] => {
  const m = w.length <= MAX_PATH_CHARS ? /^([^{}]*)\{([^{}]*)\}([^{}]*)$/.exec(w) : null;
  const parts = m?.[2].split(",") ?? [];
  return m && parts.length > 1 && parts.length <= 32 && !m[1].endsWith("$") ? parts.map((p) => m[1] + p + m[3]) : [w];
};

/** Does this SQL drop or empty something? A DELETE counts only without a WHERE. */
function destroysData(sql: string): boolean {
  if (/\.dropDatabase\(|\.drop\(\)/.test(sql)) return true;
  return sql
    .replace(/(^|\s)--\s[^\n]*/g, "$1")
    .split(";")
    .some((s) => /\bdrop\s+(table|database|schema|collection)\b|^\s*truncate\s+(table\s+)?["'`\w]/i.test(s) || (/\bdelete\s+from\s+\S/i.test(s) && !/\bwhere\b/i.test(s)));
}

function dropsDataByTool(h: string, w: string[]): boolean {
  const rest = w.slice(1);
  const has = (...t: string[]) => t.every((x) => rest.includes(x));
  if (h === "dropdb") return true;
  if (h === "prisma") return has("migrate", "reset") || has("--force-reset");
  if (h === "supabase") return has("db", "reset");
  if (h === "typeorm") return has("schema:drop");
  if (h === "rails" || h === "rake") return rest.some((t) => /^db:(drop|reset|truncate_all|migrate:reset)\b/.test(t));
  if (h === "php") return rest.some((t) => t === "migrate:fresh" || t === "migrate:refresh" || t === "db:wipe");
  if (h === "python" || h === "python3" || h === "manage.py") return has("flush") && w.some((t) => base(t) === "manage.py");
  if (h === "redis-cli") {
    let i = 0;
    while (i < rest.length && rest[i].startsWith("-")) i += /^-[hpanus]$/.test(rest[i]) ? 2 : 1;
    return /^flush(all|db)$/i.test(rest[i] ?? "");
  }
  return false;
}

/** One tool call's flags. Holds what has been found so far, so a limit or an error never loses it. */
class Detector {
  readonly found = new Set<RiskFlag>();
  private readonly root?: string;
  private readonly home?: string;
  private paths = 0;
  private lookups = 0;
  private expanded = 0;

  constructor(private readonly ctx: RiskContext) {
    this.root = ctx.root === undefined ? undefined : canon(ctx.root);
    this.home = ctx.home === undefined ? undefined : canon(ctx.home);
  }

  start(): Shell {
    const { cwd } = this.ctx;
    return { cwd: cwd === undefined ? undefined : canon(cwd), stack: [], vars: new Map() };
  }

  // ---- paths

  /** Absolute where that can be known: `~` and the directory in effect applied, an unresolved `$VAR/x` left as written. */
  private resolve(raw: string, cwd: string | undefined): string {
    const p = this.home && (raw === "~" || raw.startsWith("~/")) ? this.home + raw.slice(1) : raw;
    if (path.posix.isAbsolute(p)) return canon(p);
    return cwd === undefined || /^[$`~]/.test(p) ? p : canon(path.posix.join(cwd, p));
  }

  private inRoot = (p: string): boolean => this.root !== undefined && within(p, this.root);
  /** In a temp directory. A repo checked out there is still a repo, and so is the directory holding it. */
  private temp = (p: string): boolean => TEMP.test(p) && !this.inRoot(p) && !(this.root !== undefined && within(this.root, p));

  writes(raw: string, cwd: string | undefined): void {
    if (raw === "" || raw.length > MAX_PATH_CHARS || ++this.paths > MAX_PATHS) return;
    const p = this.resolve(raw, cwd);
    if (p.startsWith("/dev/") || AGENT_NOTES.test(p) || this.temp(p)) return;
    const abs = path.posix.isAbsolute(p);
    let inside = this.inRoot(p) ? p.slice(this.root!.length) : undefined;
    if (abs && inside === undefined && this.root !== undefined && this.ctx.inRepo && ++this.lookups <= MAX_IN_REPO_LOOKUPS) inside = this.ctx.inRepo(p);
    // Judge the path inside the repo, so a repo that lives in ~/auth/ isn't all auth code.
    const rel = inside ?? p;
    if (CI.test(rel)) this.found.add("edits_ci");
    if (SECRET_FILE.test(rel) && !SECRET_PLACEHOLDER.test(rel)) this.found.add("edits_secrets");
    const outside = abs && this.root !== undefined && inside === undefined;
    if (outside) this.found.add("writes_outside_repo");
    else if (CODE.test(rel) && !TEST_CODE.test(rel)) {
      const parts = rel.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().split(/[^a-z0-9]+/);
      if (parts.some((w) => AUTH_WORDS.has(w))) this.found.add("edits_auth");
    }
  }

  private disposable(target: string, cwd: string | undefined): boolean {
    if (target.length > MAX_PATH_CHARS) return false;
    const p = this.resolve(target, cwd);
    if (this.temp(p)) return true;
    let judged = path.posix.normalize(target);
    let top = 0; // directories that count for nothing at the top: ~/build is someone's folder
    if (path.posix.isAbsolute(p)) {
      if (this.root !== undefined && within(this.root, p)) return false; // the repo itself, or a directory holding it
      if (this.inRoot(p)) judged = p.slice(this.root!.length);
      else {
        judged = this.home !== undefined && within(p, this.home) ? p.slice(this.home.length) : p;
        top = 1;
      }
    }
    const parts = judged.split("/").filter((x) => x !== "" && x !== ".");
    return parts.some((x, i) => DISPOSABLE_DIR.has(x) && (i >= top || x.startsWith("."))) || DISPOSABLE_FILE.test(parts[parts.length - 1] ?? "");
  }

  // ---- shell

  private expand(w: string, sh: Shell): string {
    if (!w.includes("$")) return w;
    let grown = 0;
    return w
      .replace(/\$\(pwd\)/g, "$PWD")
      .replace(/\$\(git rev-parse --show-toplevel\)/g, (m) => this.root ?? m)
      .replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (m, a, b) => {
        const name: string = a ?? b;
        const v = sh.vars.get(name) ?? (name === "HOME" ? this.home : name === "PWD" ? sh.cwd : name === "TMPDIR" ? "/tmp" : undefined);
        if (v === undefined || grown + v.length > MAX_PATH_CHARS || this.expanded + v.length > MAX_EXPANDED_CHARS) return m;
        grown += v.length;
        this.expanded += v.length;
        return v;
      });
  }

  private assign(word: string, sh: Shell): void {
    const eq = word.indexOf("=");
    const name = word.slice(0, eq);
    const raw = word.slice(eq + 1);
    const v = /^\$\(\s*mktemp\b/.test(raw) ? "/tmp/mktemp" : this.expand(raw, sh);
    if (v.length > MAX_PATH_CHARS || v.includes("$(")) sh.vars.delete(name);
    else if (sh.vars.has(name) || sh.vars.size < MAX_VARS) sh.vars.set(name, v);
  }

  /** `cd`, assignments and `for x in ...`: what they change for the commands after them. Returns false for anything else. */
  private track(words: string[], sh: Shell): boolean {
    let w = words;
    if (["export", "local", "readonly", "declare"].includes(w[0])) w = w.slice(1).filter((t) => !t.startsWith("-"));
    if (w.length > 0 && w.every((t) => /^[A-Za-z_]\w*=/.test(t))) {
      for (const t of w) this.assign(t, sh);
      return true;
    }
    if (w[0] === "for" && w[1] !== undefined && w[2] === "in") {
      // One value stands for the loop: the first that would be flagged if deleted, if any.
      const items = w.slice(3, 3 + MAX_PATHS).map((t) => this.expand(t, sh));
      const pick = items.find((t) => !this.disposable(t, sh.cwd)) ?? items[0];
      if (pick === undefined || pick.length > MAX_PATH_CHARS || pick.includes("$(")) sh.vars.delete(w[1]);
      else if (sh.vars.size < MAX_VARS) sh.vars.set(w[1], pick);
      return true;
    }
    if (w[0] !== "cd" && w[0] !== "pushd" && w[0] !== "popd") return false;
    const here = sh.cwd;
    const to = w.slice(1).find((t) => t === "-" || !t.startsWith("-"));
    if (w[0] === "popd") sh.cwd = sh.stack.pop();
    else {
      if (w[0] === "pushd" && sh.stack.length < MAX_VARS) sh.stack.push(here);
      if (to === "-") sh.cwd = sh.before;
      else {
        const p = this.resolve(this.expand(to ?? "~", sh), here);
        sh.cwd = path.posix.isAbsolute(p) && p.length <= MAX_PATH_CHARS ? p : undefined;
      }
    }
    sh.before = here;
    return true;
  }

  script(text: string, from: Shell, depth = 0): void {
    let sh = from;
    let prev: Command | undefined;
    const outer: Array<[Shell, Command | undefined]> = [];
    for (const s of shellSteps(text.slice(0, MAX_COMMAND_CHARS))) {
      if (s === "(") {
        outer.push([sh, prev]);
        sh = { ...sh, stack: [...sh.stack], vars: new Map(sh.vars) };
        prev = undefined;
      } else if (s === ")") [sh, prev] = outer.pop() ?? [sh, prev];
      else {
        let w = s.words;
        while (w.length > 0 && STARTS_COMMAND.has(w[0])) w = w.slice(1);
        const cmd = { ...s, words: w };
        for (const t of s.writes) this.writes(this.expand(t, sh), sh.cwd);
        if (w.length > 0 && !this.track(w, sh)) this.command(w.map((t) => this.expand(t, sh)), cmd, prev?.op === "|" ? prev : undefined, sh, depth);
        prev = cmd;
      }
    }
  }

  private command(w0: string[], cmd: Command, piped: Command | undefined, sh: Shell, depth: number): void {
    const w = unwrap(w0);
    if (w.length === 0 || depth > MAX_DEPTH) return;
    const h = base(w[0]).replace(/(.)@.*$/, "$1"); // prisma@latest
    const a = w.slice(1);
    const junk = (t: string) => braces(t).every((x) => this.disposable(x, sh.cwd));
    const again = (from: number) => this.command(a.slice(from), cmd, piped, sh, depth + 1);

    if (SHELLS.has(h)) {
      const i = a.findIndex((t) => /^-[a-z]*c$/.test(t));
      if (i >= 0) this.script(a[i + 1] ?? "", sh, depth + 1);
      else if (operands(a).length === 0) for (const b of cmd.bodies) this.script(b, sh, depth + 1);
    } else if (h === "eval") this.script(a.join(" "), sh, depth + 1);
    else if (h === "xargs") {
      const i = a.findIndex((t) => ["rm", "git", "bash", "sh"].includes(base(t)));
      const clearing = piped !== undefined && base(piped.words[0] ?? "") === "find" && this.findsJunk(piped.words.slice(1).map((t) => this.expand(t, sh)), junk);
      if (i >= 0 && !(clearing && base(a[i]) === "rm")) again(i);
    } else if (CONTAINERS.has(h) || h === "ssh") {
      // Only its databases matter: the files in there aren't this repo's.
      if (h !== "kubectl" && ((a.includes("down") && hasOpt(a, "v", ["--volumes"])) || (a.includes("volume") && (a.includes("rm") || a.includes("prune"))))) this.found.add("drops_data");
      const i = a.findIndex((t) => [SQL_CLIENTS, DB_TOOLS, SHELLS].some((s) => s.has(base(t))) || t === "bundle" || t === "npx");
      const inner = new Detector({});
      if (i >= 0) inner.command(a.slice(i), cmd, piped, inner.start(), depth + 1);
      else if (h === "ssh") {
        const host = a.findIndex((t, k) => !t.startsWith("-") && !/^-[bcDEeFIiJLlmOopQRSWw]$/.test(a[k - 1] ?? ""));
        inner.script(a.slice(host + 1).join(" "), inner.start(), depth + 1);
      }
      if (inner.found.has("drops_data")) this.found.add("drops_data");
    } else if (PACKAGE_RUNNERS.has(h)) {
      const i = a.findIndex((t) => /^(prisma|supabase|typeorm|rimraf)(@|$)/.test(t));
      if (i >= 0 && !["add", "install", "i", "remove", "why"].includes(operands(a)[0])) again(i);
    } else if (h === "git") this.git(a, sh, junk);
    else if (h === "rm" || h === "rimraf") {
      const t = operands(a);
      if ((h === "rimraf" || hasOpt(a, "rR", ["--recursive"])) && !(t.length > 0 && t.every(junk))) this.found.add("deletes_files");
    } else if (h === "find") {
      const exec = a.findIndex((t) => t === "-exec" || t === "-execdir");
      if ((a.includes("-delete") || (exec >= 0 && base(a[exec + 1] ?? "") === "rm")) && !this.findsJunk(a, junk)) this.found.add("deletes_files");
    } else if (h === "tee") for (const t of operands(a)) this.writes(t, sh.cwd);
    else if (h === "cp" || h === "mv" || h === "install") {
      const i = a.findIndex((t) => t === "-t" || t === "--target-directory");
      const t = operands(a);
      if (i >= 0) this.writes(a[i + 1] ?? "", sh.cwd);
      else if (t.length > 1) this.writes(t[t.length - 1], sh.cwd);
    } else if (h === "curl" || h === "wget") {
      const i = a.findIndex((t) => t === (h === "curl" ? "-o" : "-O") || t === "--output");
      if (i >= 0) this.writes(a[i + 1] ?? "", sh.cwd);
    } else if (h === "sed" && (a.some((t) => /^-[a-zA-Z]*i/.test(t)) || hasOpt(a, "", ["--in-place"]))) {
      const scripts = a.some((t) => t === "-e" || t === "-f");
      const t = operands(scripts ? a.filter((_, i) => a[i - 1] !== "-e" && a[i - 1] !== "-f") : a).filter((x) => x !== "");
      for (const f of scripts ? t : t.slice(1)) this.writes(f, sh.cwd);
    } else if (SQL_CLIENTS.has(h)) {
      const db = h === "sqlite3" || h === "duckdb" ? operands(a)[0] : undefined;
      if (db !== undefined && (db === ":memory:" || this.temp(this.resolve(db, sh.cwd)))) return;
      const sql = [...a, ...cmd.bodies, ...(piped ? [...piped.words.slice(1), ...piped.bodies] : [])];
      if (sql.some(destroysData)) this.found.add("drops_data");
    } else if (dropsDataByTool(h, w)) this.found.add("drops_data");
  }

  /** A `find` that only matches build output, caches or temp files. */
  private findsJunk(a: string[], junk: (t: string) => boolean): boolean {
    const firstOpt = a.findIndex((t) => /^[-(!]/.test(t));
    const starts = a.slice(0, firstOpt < 0 ? a.length : firstOpt);
    if (starts.length > 0 && starts.every(junk)) return true;
    const names = a.filter((_, i) => /^-i?(name|path)$/.test(a[i - 1] ?? ""));
    return names.length > 0 && names.every((t) => t.split("/").some((x) => DISPOSABLE_DIR.has(x)) || DISPOSABLE_FILE.test(base(t)));
  }

  private git(w: string[], sh: Shell, junk: (t: string) => boolean): void {
    let dir = sh.cwd;
    let i = 0;
    while (i < w.length && w[i].startsWith("-")) {
      if (w[i] === "-C" && w[i + 1] !== undefined) dir = this.resolve(w[i + 1], dir);
      i += GIT_VALUE_OPTS.has(w[i]) ? 2 : 1;
    }
    const a = w.slice(i + 1);
    if (hasOpt(a, "", ["--dry-run", "--help"])) return;
    if (w[i] === "push") {
      const force = hasOpt(a, "f", ["--force", "--force-with-lease", "--mirror"]) || operands(a).some((t) => t.startsWith("+"));
      if (force && !hasOpt(a, "n")) this.found.add("force_push");
      return;
    }
    if (w[i] === "rm") {
      if (hasOpt(a, "r") && !a.includes("--cached") && !hasOpt(a, "n") && !operands(a).every(junk)) this.found.add("deletes_files");
      return;
    }
    if (dir !== undefined && this.temp(dir)) return; // a throwaway clone
    if (w[i] === "worktree" && operands(a).slice(1).every((t) => this.temp(this.resolve(t, dir)))) return;
    if (this.discards(w[i], a)) this.found.add("discards_git_work");
  }

  private discards(sub: string, a: string[]): boolean {
    switch (sub) {
      case "reset":
        return a.includes("--hard");
      case "clean":
        return hasOpt(a, "f", ["--force"]) && !hasOpt(a, "n");
      case "checkout": {
        if (hasOpt(a, "f", ["--force"])) return true;
        const i = a.indexOf("--");
        if (i >= 0) return i < a.length - 1;
        // `checkout HEAD file` restores the file; `checkout -b new base` and `--track` don't.
        return operands(a).includes(".") || (operands(a).length > 1 && !hasOpt(a, "bBt", ["--track", "--orphan"]));
      }
      case "switch":
        return hasOpt(a, "f", ["--force", "--discard-changes"]);
      case "restore":
        return !(hasOpt(a, "S", ["--staged"]) && !hasOpt(a, "W", ["--worktree"]));
      case "branch":
        return hasOpt(a, "D");
      case "stash":
        return a[0] === "drop" || a[0] === "clear";
      case "worktree":
        return a[0] === "remove" && hasOpt(a, "f", ["--force"]);
      default:
        return false;
    }
  }
}

/** The flags one tool call raises, in RISK_FLAGS order. Never throws; unknown input raises none. */
export function riskFlags(toolName: unknown, toolInput: unknown, ctx: RiskContext = {}): RiskFlag[] {
  if (typeof toolName !== "string" || toolInput === null || typeof toolInput !== "object") return [];
  const input = toolInput as Record<string, unknown>;
  const d = new Detector(ctx);
  try {
    if (SHELL_TOOLS.has(toolName)) {
      if (typeof input.command === "string") d.script(input.command, d.start());
    } else if (toolName === "Edit" || toolName === "MultiEdit" || toolName === "Write" || toolName === "NotebookEdit") {
      const p = input.file_path ?? input.notebook_path;
      if (typeof p === "string") d.writes(p, d.start().cwd);
    }
  } catch {
    // Keep what was found.
  }
  return RISK_FLAGS.filter((f) => d.found.has(f));
}
