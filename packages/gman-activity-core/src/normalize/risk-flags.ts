// Which of the RISK_FLAGS a tool call raises, from its raw input. Only the flags
// leave this module; command text and full paths never enter a record.
//
// These are prompts to look, not verdicts, so a rule earns its place by being
// right when it fires: clearing build output or a temp directory isn't flagged.

import path from "path";
import { RISK_FLAGS, type RiskFlag } from "../risk";
import { base, MAX_COMMAND_CHARS, MAX_DEPTH, MAX_SEGMENTS, splitSegments, unwrap, words } from "./command-category";
import { SHELL_TOOLS } from "./exit-code";

export interface RiskContext {
  /** Where the call ran. */
  cwd?: string;
  /** Top directory of the git work tree containing cwd. Without it nothing counts as outside the repo. */
  root?: string;
  /** The user's home directory, to resolve `~`. */
  home?: string;
}

// ---------- paths ----------

const CI = /(^|\/)(\.github\/(workflows|actions)\/|\.circleci\/|\.buildkite\/|\.gitlab-ci\.ya?ml$|\.travis\.ya?ml$|\.drone\.ya?ml$|azure-pipelines\.ya?ml$|bitbucket-pipelines\.ya?ml$|Jenkinsfile$)/;
const SECRET_FILE = /(^|\/)(\.env(\.[\w.-]+)?|\.envrc|\.npmrc|\.pypirc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(ya?ml|json|toml|env)|[^/]+\.(pem|key|p12|pfx|tfvars)|\.kube\/config)$/i;
const SECRET_PLACEHOLDER = /\.(example|sample|template|dist|defaults?)$/i;
const AUTH_WORDS = new Set(["auth", "authn", "authz", "oauth", "oauth2", "authentication", "authorization", "sso", "rbac", "permissions"]);
const NOT_PRODUCT_CODE = /\.(md|mdx|txt|snap)$|\.(test|spec)\.[a-z]+$|_test\.[a-z]+$|(^|\/)(tests?|__tests__|docs|fixtures|node_modules)\//i;

const TEMP = /^(\/private)?\/(tmp|var\/folders|var\/tmp)(\/|$)|^\/dev\/|^\$\{?TMPDIR\b/;
/** Claude Code's own notes, written in most sessions. */
const AGENT_NOTES = /\/\.claude\/(plans|projects|todos)\//;

const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");

/** Absolute where that can be known: `~` and the directory in effect applied, an unresolved `$VAR/x` left as written. */
function resolve(raw: string, dir: string | undefined, home: string | undefined): string {
  const p = home && (raw === "~" || raw.startsWith("~/")) ? home + raw.slice(1) : raw;
  if (path.posix.isAbsolute(p)) return path.posix.normalize(p);
  return dir === undefined || /^[$`~]/.test(p) ? p : path.posix.join(dir, p);
}

function pathFlags(raw: string, ctx: RiskContext, out: Set<RiskFlag>): void {
  const p = resolve(raw, ctx.cwd, ctx.home);
  if (TEMP.test(p) || AGENT_NOTES.test(p)) return;
  const abs = path.posix.isAbsolute(p) ? p : undefined;
  const inRepo = abs !== undefined && ctx.root !== undefined && within(abs, ctx.root);
  // Judge the path inside the repo, so a repo that lives in ~/auth/ isn't all auth code.
  const rel = inRepo ? abs!.slice(ctx.root!.length) : p;
  if (CI.test(rel)) out.add("edits_ci");
  if (SECRET_FILE.test(rel) && !SECRET_PLACEHOLDER.test(rel)) out.add("edits_secrets");
  if ((inRepo || abs === undefined || ctx.root === undefined) && !NOT_PRODUCT_CODE.test(rel)) {
    const parts = rel.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().split(/[^a-z0-9]+/);
    if (parts.some((w) => AUTH_WORDS.has(w))) out.add("edits_auth");
  }
  if (abs !== undefined && ctx.root !== undefined && !inRepo) out.add("writes_outside_repo");
}

// ---------- shell ----------

/** Build output, caches and dependencies: made to be deleted. */
const DISPOSABLE_DIR = new Set([
  "node_modules", "dist", "build", "out", "target", "coverage", "tmp", "temp", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache",
  ".vite", ".svelte-kit", ".output", ".vercel", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nyc_output", "__pycache__",
  ".venv", "venv", ".gradle", "DerivedData", "test-results", "playwright-report",
]);
const DISPOSABLE_FILE = /(\.(pyc|pyo|log|tmp|swp|bak|orig|tsbuildinfo|egg-info)|^\.DS_Store)$/;

function disposable(target: string, ctx: RiskContext): boolean {
  const p = resolve(target, ctx.cwd, ctx.home);
  if (TEMP.test(p)) return true;
  let judged = path.posix.normalize(target);
  if (ctx.root !== undefined && path.posix.isAbsolute(p)) {
    if (within(ctx.root, p)) return false; // the repo itself, or a directory holding it
    if (within(p, ctx.root)) judged = p.slice(ctx.root.length); // a repo that lives in ~/build/ isn't all build output
  }
  const parts = judged.split("/").filter((x) => x !== "" && x !== ".");
  return parts.some((x) => DISPOSABLE_DIR.has(x)) || DISPOSABLE_FILE.test(parts[parts.length - 1] ?? "");
}

/**
 * What earlier parts of the same command line established: `D=/tmp/x; rm -rf $D` and
 * `cd /tmp/x && rm -rf out` are about a temp directory. cwd follows `cd`, and is
 * undefined once it goes somewhere that can't be worked out.
 */
interface Shell extends RiskContext {
  vars: Map<string, string>;
}
const ASSIGNMENT = /^(?:export\s+|local\s+)?([A-Za-z_]\w*)=([\s\S]*)$/;

const expand = (w: string, sh: Shell): string =>
  w.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (m, a, b) => sh.vars.get(a ?? b) ?? m);

function track(seg: string, sh: Shell): void {
  const m = ASSIGNMENT.exec(seg);
  if (m) {
    if (/^"?\$\(\s*mktemp\b/.test(m[2])) sh.vars.set(m[1], "/tmp/mktemp");
    else {
      const v = words(m[2]);
      if (v.length === 1) sh.vars.set(m[1], expand(v[0], sh));
      else sh.vars.delete(m[1]);
    }
    return;
  }
  const w = unwrap(words(seg));
  if (w[0] !== "cd" && w[0] !== "pushd") return;
  const to = resolve(expand(w[1] ?? "~", sh), sh.cwd, sh.home);
  sh.cwd = path.posix.isAbsolute(to) ? to : undefined;
}

/** `-rf` style: does any short-option cluster contain one of these letters, or a long option match? */
const hasOpt = (a: string[], letters: string, long: readonly string[] = []): boolean => {
  for (const t of a) {
    if (t === "--") return false;
    if (t.startsWith("--") ? long.includes(t.split("=")[0]) : /^-[A-Za-z]+$/.test(t) && [...letters].some((l) => t.includes(l))) return true;
  }
  return false;
};
const operands = (a: string[]): string[] => {
  const i = a.indexOf("--");
  return i < 0 ? a.filter((t) => !t.startsWith("-")) : [...a.slice(0, i).filter((t) => !t.startsWith("-")), ...a.slice(i + 1)];
};

const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

function gitFlag(w: string[]): RiskFlag | undefined {
  let i = 1;
  while (i < w.length && w[i].startsWith("-")) i += GIT_VALUE_OPTS.has(w[i]) ? 2 : 1;
  const sub = w[i];
  const a = w.slice(i + 1);
  if (hasOpt(a, "", ["--dry-run", "--help"])) return undefined;
  switch (sub) {
    case "push":
      if (hasOpt(a, "n")) return undefined;
      return hasOpt(a, "f", ["--force", "--force-with-lease", "--mirror"]) || operands(a).some((t) => t.startsWith("+")) ? "force_push" : undefined;
    case "reset":
      return a.includes("--hard") ? "discards_git_work" : undefined;
    case "clean":
      return hasOpt(a, "f", ["--force"]) && !hasOpt(a, "n") ? "discards_git_work" : undefined;
    case "checkout":
      return hasOpt(a, "f", ["--force"]) || (a.includes("--") && a.indexOf("--") < a.length - 1) || operands(a).includes(".") ? "discards_git_work" : undefined;
    case "switch":
      return hasOpt(a, "f", ["--force", "--discard-changes"]) ? "discards_git_work" : undefined;
    case "restore":
      return hasOpt(a, "S", ["--staged"]) && !hasOpt(a, "W", ["--worktree"]) ? undefined : "discards_git_work";
    case "branch":
      return hasOpt(a, "D") ? "discards_git_work" : undefined;
    case "stash":
      return a[0] === "drop" || a[0] === "clear" ? "discards_git_work" : undefined;
    default:
      return undefined;
  }
}

const SQL_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "duckdb", "cockroach", "clickhouse-client", "snowsql", "bq", "mongosh", "mongo"]);
const RUNS_INSIDE = new Set(["docker", "podman", "kubectl", "docker-compose", "ssh"]);
const DESTRUCTIVE_SQL = /\bdrop\s+(table|database|schema|collection)\b|\btruncate\s+(table\s+)?["'`\w]|\bdelete\s+from\s+[\w."`]+\s*(;|["']|$)|\.dropDatabase\(|\.drop\(\)/im;

function dropsDataByTool(h: string, w: string[]): boolean {
  const rest = w.slice(1);
  const has = (...t: string[]) => t.every((x) => rest.includes(x));
  if (h === "dropdb") return true;
  if (h === "prisma") return has("migrate", "reset") || has("--force-reset");
  if (h === "supabase") return has("db", "reset");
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

/** Files a simple command redirects into (`> f`, `>>f`, `&> f`), outside quotes. */
function redirectTargets(seg: string): string[] {
  const out: string[] = [];
  let q: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === "\\" && q !== "'") { i++; continue; }
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c !== ">") continue;
    while (seg[i + 1] === ">" || seg[i + 1] === "|") i++;
    if (seg[i + 1] === "&" || seg[i + 1] === "(") continue; // 2>&1, >(process)
    const target = words(seg.slice(i + 1))[0];
    if (target) out.push(target);
  }
  return out;
}

function wordsFlags(w0: string[], ctx: Shell, out: Set<RiskFlag>, depth: number): boolean {
  const w = unwrap(w0).map((t) => expand(t, ctx));
  if (w.length === 0) return false;
  const junk = (t: string) => disposable(t, ctx);
  const h = base(w[0]);
  const a = w.slice(1);
  if ((h === "bash" || h === "sh" || h === "zsh") && depth < MAX_DEPTH) {
    const i = a.findIndex((t) => /^-[a-z]*c$/.test(t));
    if (i >= 0 && a[i + 1] !== undefined) return textFlags(a[i + 1], ctx, out, depth + 1);
  }
  if (h === "xargs" && depth < MAX_DEPTH) {
    const i = a.findIndex((t) => ["rm", "git", "bash", "sh"].includes(base(t)));
    return i >= 0 ? wordsFlags(a.slice(i), ctx, out, depth + 1) : false;
  }
  if (h === "git") {
    const f = gitFlag(w);
    if (f) out.add(f);
  } else if (h === "rm") {
    if (hasOpt(a, "rR", ["--recursive"]) && !(operands(a).length > 0 && operands(a).every(junk))) out.add("deletes_files");
  } else if (h === "find") {
    const execs = a.findIndex((t) => t === "-exec" || t === "-execdir");
    if (a.includes("-delete") || (execs >= 0 && base(a[execs + 1] ?? "") === "rm")) {
      const firstOpt = a.findIndex((t) => t.startsWith("-"));
      const starts = a.slice(0, firstOpt < 0 ? a.length : firstOpt);
      const names = a.flatMap((t, i) => (t === "-name" || t === "-iname" ? [a[i + 1] ?? ""] : []));
      if (!(starts.length > 0 && starts.every(junk)) && !(names.length > 0 && names.every((t) => DISPOSABLE_DIR.has(t) || DISPOSABLE_FILE.test(t)))) out.add("deletes_files");
    }
  } else if (h === "tee") {
    for (const t of operands(a)) pathFlags(t, ctx, out);
  } else if (h === "sed" && (a.some((t) => /^-[a-zA-Z]*i/.test(t)) || hasOpt(a, "", ["--in-place"]))) {
    const t = operands(a);
    if (t.length > 1) pathFlags(t[t.length - 1], ctx, out);
  } else if (dropsDataByTool(h, w)) out.add("drops_data");
  return SQL_CLIENTS.has(h) || (RUNS_INSIDE.has(h) && a.some((t) => t.split(/\s+/).some((x) => SQL_CLIENTS.has(base(x)))));
}

/** Adds the flags for a command; returns whether it runs a SQL client (its SQL may arrive by pipe or heredoc). */
function textFlags(text: string, ctx: RiskContext, out: Set<RiskFlag>, depth: number): boolean {
  let sql = false;
  const sh: Shell = { ...ctx, vars: new Map((ctx as Partial<Shell>).vars ?? []) };
  for (const s of splitSegments(text).slice(0, MAX_SEGMENTS)) {
    for (const t of redirectTargets(s.text)) pathFlags(expand(t, sh), sh, out);
    if (wordsFlags(words(s.text), sh, out, depth)) sql = true;
    track(s.text, sh);
  }
  if (sql && DESTRUCTIVE_SQL.test(text)) out.add("drops_data");
  return sql;
}

/** The flags one tool call raises, in RISK_FLAGS order. Never throws; unknown input raises none. */
export function riskFlags(toolName: unknown, toolInput: unknown, ctx: RiskContext = {}): RiskFlag[] {
  if (typeof toolName !== "string" || toolInput === null || typeof toolInput !== "object") return [];
  const input = toolInput as Record<string, unknown>;
  const out = new Set<RiskFlag>();
  try {
    if (SHELL_TOOLS.has(toolName)) {
      if (typeof input.command === "string") textFlags(input.command.slice(0, MAX_COMMAND_CHARS), ctx, out, 0);
    } else if (toolName === "Edit" || toolName === "MultiEdit" || toolName === "Write" || toolName === "NotebookEdit") {
      const p = input.file_path ?? input.notebook_path;
      if (typeof p === "string" && p.length > 0) pathFlags(p, ctx, out);
    }
  } catch {
    return [];
  }
  return RISK_FLAGS.filter((f) => out.has(f));
}
