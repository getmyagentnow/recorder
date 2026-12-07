// What kind of shell command a Bash tool call ran, computed from the command
// text on the machine that recorded it. Only the category leaves this module;
// the command text never enters a record.
//
// Deterministic and table-driven: the command is split into simple commands on
// top-level `&&`, `||`, `;`, `|`, `&` and newlines (heredoc bodies are skipped),
// wrappers (env assignments, sudo, npx, uv run, ...) are peeled off, each simple
// command is classified, and the most significant category wins. A test run
// anywhere in a chain makes the whole call a test run, because "did the tests
// run after the last edit" is the question this answers.

export const COMMAND_CATEGORIES = [
  "test",
  "typecheck",
  "lint",
  "build",
  "install",
  "git",
  "script",
  "other",
  "file",
] as const;

export type CommandCategory = (typeof COMMAND_CATEGORIES)[number];

// Most significant first. "file" (ls, cat, cd, grep...) is the least informative,
// so `curl ... | grep x` is "other" and `cd dir && npm test` is "test".
const RANK: Record<CommandCategory, number> = Object.fromEntries(
  COMMAND_CATEGORIES.map((c, i) => [c, i])
) as Record<CommandCategory, number>;

const better = (a: CommandCategory | undefined, b: CommandCategory | undefined): CommandCategory | undefined =>
  a === undefined ? b : b === undefined ? a : RANK[b] < RANK[a] ? b : a;

const MAX_COMMAND_CHARS = 16_384;
const MAX_SEGMENTS = 64;
const MAX_DEPTH = 2;

interface Segment {
  text: string;
  /** The operator that ended it: "&&", "||", ";", "|", "&", "\n", or "" at the end. */
  op: string;
}

/**
 * Split on top-level control operators, respecting quotes and backslashes, and
 * drop heredoc bodies (`<<WORD`, `<<'WORD'`, `<<-WORD` up to the line equal to
 * WORD; leading tabs stripped for `<<-`). A here-string (`<<<`) is not a heredoc.
 */
function splitSegments(cmd: string): Segment[] {
  const out: Segment[] = [];
  let cur = "";
  let q: '"' | "'" | null = null;
  const heredocs: Array<{ word: string; stripTabs: boolean }> = [];
  const push = (op: string) => {
    out.push({ text: cur.trim(), op });
    cur = "";
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      cur += c;
      if (c === "\\" && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else if (c === q) q = null;
      continue;
    }
    if (c === "\\" && i + 1 < cmd.length) {
      cur += c + cmd[++i];
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    if (c === "<" && cmd.startsWith("<<<", i)) {
      cur += "<<<";
      i += 2;
      continue;
    }
    if (c === "<" && cmd[i + 1] === "<") {
      const m = /^<<([-~]?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"]+))/.exec(cmd.slice(i, i + 256));
      if (m) {
        heredocs.push({ word: m[2] ?? m[3] ?? m[4], stripTabs: m[1] === "-" });
        cur += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === "\n" && heredocs.length > 0) {
      push("\n");
      let j = i + 1;
      for (const h of heredocs) {
        while (j < cmd.length) {
          const nl = cmd.indexOf("\n", j);
          const end = nl < 0 ? cmd.length : nl;
          const line = h.stripTabs ? cmd.slice(j, end).replace(/^\t+/, "") : cmd.slice(j, end);
          j = end + 1;
          if (line === h.word) break;
        }
      }
      heredocs.length = 0;
      i = j - 1;
      continue;
    }
    if (c === "&" && (cur.endsWith(">") || cur.endsWith("<") || cmd[i + 1] === ">")) {
      cur += c; // `2>&1`, `<&3` and `&>file` are redirections, not separators
      continue;
    }
    if (c === "&" || c === "|" || c === ";" || c === "\n") {
      let op = c;
      if ((c === "&" || c === "|") && cmd[i + 1] === c) op = cmd[++i] + c;
      else if (c === "|" && cmd[i + 1] === "&") i++; // `|&` pipes stderr too: still a pipe
      push(op);
      continue;
    }
    cur += c;
  }
  push("");
  return out.filter((s) => s.text.length > 0);
}

/** Whitespace-split one simple command into words, removing quotes. */
function words(seg: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let q: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && i + 1 < seg.length) cur += seg[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      has = true;
      continue;
    }
    if (c === "\\" && i + 1 < seg.length) {
      cur += seg[++i];
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += c;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

const base = (w: string): string => {
  const i = w.lastIndexOf("/");
  return i >= 0 ? w.slice(i + 1) : w;
};

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const BARE_REDIRECT = /^[0-9]*(?:>>?|<|&>>?|>&|<&|<<<|<<[-~]?)$/;
const ATTACHED_REDIRECT = /^[0-9]*[<>&]/;

/** Remove redirections: a bare operator takes its target with it (`> out.txt`, `<< EOF`). */
function dropRedirects(w: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < w.length; i++) {
    if (BARE_REDIRECT.test(w[i])) i++;
    else if (!ATTACHED_REDIRECT.test(w[i])) out.push(w[i]);
  }
  return out;
}

/** Options that take a separate value, per wrapper (`nice -n 10`, `sudo -u bob`). */
const WRAPPER_VALUE_OPTS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "--user", "--group", "--host", "--prompt", "--chdir", "--role", "--type", "--other-user", "--command-timeout"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
  time: new Set(["-f", "-o", "--format", "--output"]),
  exec: new Set(["-a"]),
  caffeinate: new Set(["-t", "-w"]),
  nohup: new Set(),
  command: new Set(),
};

/** Skip a wrapper's own options (and their values), plus env assignments for `env`. */
function skipOptions(a: string[], valueOpts: ReadonlySet<string>, assignments: boolean): string[] {
  let i = 0;
  while (i < a.length) {
    const t = a[i];
    if (t === "--") return a.slice(i + 1);
    if (assignments && ENV_ASSIGN.test(t)) i += 1;
    else if (t.startsWith("-") && t.length > 1) i += valueOpts.has(t) ? 2 : 1;
    else break;
  }
  return a.slice(i);
}

/** Peel wrappers that run another command. Returns the remaining words. */
function unwrap(w: string[]): string[] {
  let a = dropRedirects(w);
  for (let guard = 0; guard < 16 && a.length > 0; guard++) {
    const h = base(a[0]);
    if (h === "(" || h === "{" || h === "!") a = a.slice(1);
    else if (a[0].startsWith("(")) a = [a[0].slice(1), ...a.slice(1)].filter((x) => x.length > 0);
    else if (ENV_ASSIGN.test(a[0])) a = a.slice(1);
    else if (WRAPPER_VALUE_OPTS[h]) {
      a = skipOptions(a.slice(1), WRAPPER_VALUE_OPTS[h], h === "env");
      if (h === "timeout") a = a.slice(1); // the duration
    } else if (h === "npx" || h === "bunx" || h === "pnpx") {
      a = a.slice(1);
      while (a.length > 0 && a[0].startsWith("-")) a = a[0] === "-p" || a[0] === "--package" ? a.slice(2) : a.slice(1);
    } else if ((h === "uv" || h === "poetry" || h === "pipenv" || h === "pdm" || h === "hatch") && a[1] === "run") {
      a = a.slice(2);
      while (a.length > 0 && a[0].startsWith("-")) a = a.slice(1);
    } else if (h === "bundle" && a[1] === "exec") a = a.slice(2);
    else if (h === "dotenv" && a.includes("--")) a = a.slice(a.indexOf("--") + 1);
    else break;
  }
  return a;
}

/** Whole script/task names, then single tokens of a compound name (`build:types`, `test:unit`). */
const NAME_EXACT: Record<string, CommandCategory> = {
  "type-check": "typecheck",
  "check-types": "typecheck",
  "check-all": "test",
  all: "build",
  install: "install",
  setup: "install",
  bootstrap: "install",
};
const NAME_TOKEN: Record<string, CommandCategory> = {
  test: "test", tests: "test", spec: "test", e2e: "test", unit: "test", integration: "test",
  typecheck: "typecheck", types: "typecheck", tsc: "typecheck", typescript: "typecheck",
  lint: "lint", format: "lint", fmt: "lint", prettier: "lint", eslint: "lint", stylelint: "lint",
  build: "build", compile: "build", bundle: "build", dist: "build", package: "build",
};

/**
 * A package-script, make target or task name. The first token decides when it
 * names a category (`build:types` is a build); otherwise the most significant
 * token anywhere does (`ci-test` is a test).
 */
function byScriptName(name: string): CommandCategory | undefined {
  const n = name.toLowerCase();
  if (NAME_EXACT[n]) return NAME_EXACT[n];
  const toks = n.split(/[:_\-./]+/).filter(Boolean);
  if (toks.length === 0) return undefined;
  if (NAME_TOKEN[toks[0]]) return NAME_TOKEN[toks[0]];
  let best: CommandCategory | undefined;
  for (const t of toks) best = better(best, NAME_TOKEN[t]);
  return best;
}

const TEST_BINS = new Set([
  "jest", "vitest", "mocha", "ava", "tap", "karma", "jasmine", "pytest", "py.test", "tox", "nox", "rspec",
  "phpunit", "pest", "ctest", "bats", "behave", "nosetests", "ward", "testem",
]);
const TYPECHECK_BINS = new Set(["mypy", "pyright", "vue-tsc", "flow", "pyre", "basedpyright", "svelte-check", "tsc-files"]);
const LINT_BINS = new Set([
  "eslint", "prettier", "biome", "ruff", "flake8", "pylint", "black", "isort", "golangci-lint", "rubocop", "shellcheck",
  "stylelint", "markdownlint", "oxlint", "standard", "xo", "clippy-driver", "ktlint", "swiftlint", "hadolint", "yamllint",
  "gofmt", "rustfmt", "clang-format", "autopep8", "yapf",
]);
const BUILD_BINS = new Set([
  "webpack", "rollup", "esbuild", "vite", "parcel", "tsup", "swc", "babel", "cmake", "ninja", "msbuild", "bazel",
  "buck", "xcodebuild", "gcc", "g++", "clang", "clang++", "javac", "rustc", "dune",
]);
const FILE_BINS = new Set([
  "ls", "cat", "head", "tail", "less", "more", "wc", "find", "fd", "grep", "egrep", "fgrep", "rg", "ag", "ack", "tree",
  "stat", "file", "du", "df", "pwd", "cd", "pushd", "popd", "mkdir", "rmdir", "rm", "cp", "mv", "touch", "chmod",
  "chown", "ln", "sed", "awk", "sort", "uniq", "cut", "tr", "diff", "cmp", "realpath", "readlink", "basename",
  "dirname", "tee", "xxd", "hexdump", "od", "nl", "column", "split", "paste", "comm", "join", "fold", "rev", "tac",
  "zcat", "tar", "unzip", "zip", "gzip", "gunzip", "md5sum", "sha256sum", "shasum", "bat", "eza", "exa", "patch",
]);
const SCRIPT_BINS = new Set([
  "python", "python3", "python2", "node", "ruby", "perl", "php", "bash", "sh", "zsh", "fish", "deno", "tsx", "ts-node",
  "lua", "Rscript", "julia", "osascript", "pwsh", "powershell",
]);
const PKG = new Set(["npm", "yarn", "pnpm", "bun"]);
const INSTALL_VERBS = new Set(["install", "i", "ci", "add", "remove", "rm", "uninstall", "update", "upgrade", "up", "link", "dedupe", "prune"]);
/** Package-manager options that take a separate value, before the subcommand. */
const PKG_VALUE_OPTS = new Set(["--filter", "-F", "-C", "--prefix", "--dir", "--cwd", "--workspace"]);

/** Task names after the options of a task runner (`turbo run test lint`, `make -j4 test`). */
function taskNames(a: string[], valueOpts: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === "--") break;
    if (t.startsWith("-")) {
      if (valueOpts.has(t)) i++;
      continue;
    }
    if (!ENV_ASSIGN.test(t)) out.push(t);
  }
  return out;
}

function bestTask(names: string[], special?: (t: string) => CommandCategory | undefined): CommandCategory | undefined {
  let best: CommandCategory | undefined;
  for (const t of names) best = better(best, special?.(t) ?? byScriptName(t));
  return best;
}

interface Classified {
  category: CommandCategory;
  /** The segment's exit status is the status of the command the category describes. */
  exitDescribes: boolean;
}
const simple = (category: CommandCategory): Classified => ({ category, exitDescribes: true });

function classifyPackageManager(h: string, w: string[], depth: number): Classified {
  let a = w.slice(1);
  // Leading options: `pnpm --filter web test`, `npm --prefix app test`, `pnpm -r test`.
  while (a.length > 0 && a[0].startsWith("-")) a = PKG_VALUE_OPTS.has(a[0]) || (h === "npm" && a[0] === "-w") ? a.slice(2) : a.slice(1);
  if (h === "yarn" && a[0] === "workspace") a = a.slice(2);
  if (h === "yarn" && a[0] === "workspaces" && a[1] === "foreach") a = skipOptions(a.slice(2), new Set(["--from", "--include", "--exclude", "-j", "--jobs"]), false);
  const sub = a[0];
  if (sub === undefined) return simple(h === "yarn" ? "install" : "other");
  if (sub === "test" || sub === "t" || sub === "tst") return simple("test");
  if (INSTALL_VERBS.has(sub)) return simple("install");
  if (sub === "run" || sub === "run-script") {
    const name = a.slice(1).find((x) => !x.startsWith("-"));
    return simple(name ? (byScriptName(name) ?? "script") : "other");
  }
  if (sub === "exec" || sub === "x" || sub === "dlx") return classifyWords(a.slice(1), depth);
  // npm runs scripts only through run/test/start/stop/restart; everything else is an npm command.
  if (h === "npm") return simple(sub === "start" || sub === "stop" || sub === "restart" ? "script" : "other");
  // yarn, pnpm and bun run a script by name (`yarn build`) or a package binary (`pnpm vitest run`).
  const named = byScriptName(sub);
  if (named) return simple(named);
  if (depth < MAX_DEPTH) {
    const asCommand = classifyWords(a, depth + 1);
    if (asCommand.category !== "other") return asCommand;
  }
  return simple("script");
}

function classifyWords(w0: string[], depth: number): Classified {
  const w = unwrap(w0);
  if (w.length === 0) return simple("other");
  const h = base(w[0]);
  const a1 = w[1];
  const a2 = w[2];

  // Shells running an inline command: classify the inline command.
  if ((h === "bash" || h === "sh" || h === "zsh") && a1 === "-c" && a2 !== undefined && depth < MAX_DEPTH) {
    const inner = classifyText(a2, depth + 1);
    return { category: inner.category, exitDescribes: inner.exitDescribes };
  }

  if (h === "git" || h === "gh" || h === "hub" || h === "glab") return simple("git");
  if (PKG.has(h)) return classifyPackageManager(h, w, depth);

  if (h === "pip" || h === "pip3" || h === "pipx" || h === "conda" || h === "mamba" || h === "brew" || h === "apt" ||
      h === "apt-get" || h === "apk" || h === "dnf" || h === "yum" || h === "gem" || h === "composer") {
    return simple(a1 === "install" || a1 === "add" || a1 === "require" || a1 === "update" || a1 === "upgrade" || a1 === "uninstall" ||
      a1 === "remove" || a1 === "sync" ? "install" : "other");
  }
  if (h === "uv") return simple(a1 === "pip" || a1 === "sync" || a1 === "add" || a1 === "remove" || a1 === "lock" ? "install" : "other");
  if (h === "poetry" || h === "pipenv" || h === "pdm") {
    return simple(a1 === "install" || a1 === "add" || a1 === "lock" || a1 === "sync" || a1 === "update" ? "install" : a1 === "build" ? "build" : "other");
  }
  if (h === "bundle") return simple(a1 === undefined || a1 === "install" || a1 === "update" || a1 === "add" ? "install" : "other");

  if (h === "python" || h === "python3" || h === "python2") {
    if (a1 === "-m" && a2) {
      const m = a2.split(".")[0];
      if (m === "pytest" || m === "unittest" || m === "nose2" || m === "tox") return simple("test");
      if (m === "mypy" || m === "pyright") return simple("typecheck");
      if (m === "ruff" || m === "flake8" || m === "pylint" || m === "black" || m === "isort") return simple("lint");
      if (m === "pip") return simple("install");
      if (m === "build") return simple("build");
    }
    return simple("script");
  }
  if (h === "node" || h === "tsx" || h === "deno") {
    if (w.includes("--test")) return simple("test");
    if (h === "deno") {
      if (a1 === "test") return simple("test");
      if (a1 === "check") return simple("typecheck");
      if (a1 === "lint" || a1 === "fmt") return simple("lint");
      if (a1 === "compile") return simple("build");
      if (a1 === "install" || a1 === "add") return simple("install");
    }
    return simple("script");
  }

  if (h === "go") {
    if (a1 === "test") return simple("test");
    if (a1 === "vet" || a1 === "fmt") return simple("lint");
    if (a1 === "build") return simple("build");
    if (a1 === "get" || a1 === "install" || (a1 === "mod" && (a2 === "download" || a2 === "tidy"))) return simple("install");
    return simple(a1 === "run" ? "script" : "other");
  }
  if (h === "cargo") {
    if (a1 === "test" || a1 === "nextest" || a1 === "bench") return simple("test");
    if (a1 === "check") return simple("typecheck");
    if (a1 === "clippy" || a1 === "fmt") return simple("lint");
    if (a1 === "build") return simple("build");
    if (a1 === "add" || a1 === "fetch" || a1 === "install" || a1 === "update") return simple("install");
    return simple(a1 === "run" ? "script" : "other");
  }
  if (h === "dotnet" || h === "swift") {
    if (a1 === "test") return simple("test");
    if (a1 === "build" || a1 === "publish") return simple("build");
    if (a1 === "restore" || a1 === "add" || (h === "swift" && a1 === "package" && a2 === "resolve")) return simple("install");
    if (a1 === "format") return simple("lint");
    return simple(a1 === "run" ? "script" : "other");
  }
  if (h === "mvn" || h === "mvnw" || h === "gradle" || h === "gradlew") {
    const goals = w.slice(1).filter((x) => !x.startsWith("-"));
    if (goals.some((g) => /(^|:)(test|check|verify|integrationTest)$/.test(g))) return simple("test");
    if (goals.some((g) => /(^|:)(lint|spotless\w*|checkstyle\w*|ktlint\w*)$/.test(g))) return simple("lint");
    if (goals.length === 0 || goals.some((g) => /(^|:)(build|compile|package|assemble|install|jar|bootJar)\w*$/.test(g))) return simple("build");
    return simple(goals.some((g) => /(dependencies|resolve)/.test(g)) ? "install" : "other");
  }
  if (h === "make" || h === "just" || h === "task" || h === "rake" || h === "mix") {
    const targets = taskNames(w.slice(1), new Set(["-C", "-f", "-j", "-l", "-o", "-W", "--directory", "--file"]));
    if (h === "mix" && targets[0] === "deps.get") return simple("install");
    const best = bestTask(targets, (t) => (t === "check" ? "test" : undefined));
    return simple(best ?? (targets.length === 0 && h === "make" ? "build" : "other"));
  }
  if (h === "turbo") {
    const rest = a1 === "run" ? w.slice(2) : w.slice(1);
    return simple(bestTask(taskNames(rest, new Set(["--filter", "-F", "--scope", "--concurrency", "--cache-dir", "--graph", "--log-order", "--output-logs", "--env-mode"]))) ?? "other");
  }
  if (h === "nx") {
    let targets: string[] = [];
    if (a1 === "run-many" || a1 === "affected") {
      for (let i = 2; i < w.length; i++) {
        const m = /^--targets?=(.+)$/.exec(w[i]);
        if (m) targets.push(...m[1].split(","));
        else if ((w[i] === "-t" || w[i] === "--target" || w[i] === "--targets") && w[i + 1]) targets.push(...w[++i].split(","));
      }
    } else if (a1 === "run" && a2) targets = [a2.split(":")[1] ?? ""];
    else if (a1 && !a1.startsWith("-")) targets = [a1];
    return simple(bestTask(targets.filter(Boolean)) ?? "other");
  }
  if (h === "tsc") return simple(w.includes("-b") || w.includes("--build") ? "build" : "typecheck");
  if (h === "playwright" || h === "cypress") return simple(a1 === "test" || a1 === "run" ? "test" : "other");
  if (h === "next" || h === "nuxt" || h === "astro" || h === "remix" || h === "svelte-kit" || h === "ng") {
    if (a1 === "build") return simple("build");
    if (a1 === "lint") return simple("lint");
    return simple(a1 === "test" ? "test" : "other");
  }
  if (h === "vite" && a1 !== "build") return simple("other");
  if (h === "docker" || h === "podman") return simple(a1 === "build" || (a1 === "compose" && a2 === "build") ? "build" : "other");

  if (TEST_BINS.has(h)) return simple("test");
  if (TYPECHECK_BINS.has(h)) return simple("typecheck");
  if (LINT_BINS.has(h)) return simple("lint");
  if (BUILD_BINS.has(h)) return simple("build");
  if (h === "test" || h === "[" || h === "[[") return simple("other");
  if (FILE_BINS.has(h)) return simple("file");
  if (SCRIPT_BINS.has(h)) return simple("script");
  // A path to something executable: ./run.sh, bin/setup, scripts/x.py.
  if (w[0].includes("/") || /\.(sh|py|rb|pl|js|mjs|cjs|ts)$/.test(h)) {
    return simple(byScriptName(h.replace(/\.[a-z]+$/, "")) ?? "script");
  }
  return simple("other");
}

function classifyText(cmd: string, depth: number): Classified {
  const truncated = cmd.length > MAX_COMMAND_CHARS;
  const all = splitSegments(truncated ? cmd.slice(0, MAX_COMMAND_CHARS) : cmd);
  const segs = all.slice(0, MAX_SEGMENTS);
  if (segs.length === 0) return { category: "other", exitDescribes: false };
  const results = segs.map((s) => classifyWords(words(s.text), depth));
  let category: CommandCategory = results[0].category;
  for (const r of results) category = better(category, r.category)!;
  // The shell reports the status of the last command it ran. That is the status of
  // the categorized command only when the final segment is itself of that category,
  // runs in the foreground, and nothing was cut off.
  const lastSeg = segs[segs.length - 1];
  const last = results[results.length - 1];
  const exitDescribes =
    !truncated && all.length <= MAX_SEGMENTS && lastSeg.op !== "&" && last.category === category && last.exitDescribes;
  return { category, exitDescribes };
}

/**
 * The category of a Bash command, and whether the call's exit code is the status
 * of a command of that category (`cd app && npm test` yes; `npm test | tail` no).
 * Never throws; unknown or empty input is "other".
 */
export function classifyShellCommand(command: unknown): Classified {
  if (typeof command !== "string" || command.trim().length === 0) return { category: "other", exitDescribes: false };
  try {
    return classifyText(command, 0);
  } catch {
    return { category: "other", exitDescribes: false };
  }
}

/** The category of a Bash command. Never throws; unknown or empty input is "other". */
export function classifyCommand(command: unknown): CommandCategory {
  return classifyShellCommand(command).category;
}
