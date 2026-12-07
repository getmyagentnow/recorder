// What kind of shell command a Bash tool call ran, computed from the command
// text on the machine that recorded it. Only the category leaves this module;
// the command text never enters a record.
//
// Deterministic and table-driven: the command is split into simple commands on
// top-level `&&`, `||`, `;`, `|`, `&` and newlines, wrappers (env assignments,
// sudo, npx, uv run, ...) are peeled off, each simple command is classified, and
// the most significant category wins. A test run anywhere in a chain makes the
// whole call a test run, because "did the tests run after the last edit" is the
// question this answers.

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

const MAX_COMMAND_CHARS = 16_384;
const MAX_SEGMENTS = 64;
const MAX_DEPTH = 2;

/** Split on top-level control operators, respecting quotes and backslashes. */
function splitSegments(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: '"' | "'" | null = null;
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
    if (c === "&" || c === "|" || c === ";" || c === "\n") {
      if ((c === "&" || c === "|") && cmd[i + 1] === c) i++;
      // `2>&1` and `|&` are redirections, not separators.
      if (c === "&" && (cur.endsWith(">") || cur.endsWith("<"))) {
        cur += c;
        continue;
      }
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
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

/** Peel wrappers that run another command. Returns the remaining words. */
function unwrap(w: string[]): string[] {
  let a = w.filter((x) => !/^[0-9]*[<>]/.test(x)); // drop redirections like 2>&1, >out.txt
  for (let guard = 0; guard < 16 && a.length > 0; guard++) {
    const h = base(a[0]);
    if (h === "(" || h === "{" || h === "!") a = a.slice(1);
    else if (a[0].startsWith("(")) a = [a[0].slice(1), ...a.slice(1)].filter((x) => x.length > 0);
    else if (ENV_ASSIGN.test(a[0])) a = a.slice(1);
    else if (h === "env") {
      a = a.slice(1);
      while (a.length > 0 && (a[0].startsWith("-") || ENV_ASSIGN.test(a[0]))) a = a[0] === "-u" ? a.slice(2) : a.slice(1);
    } else if (h === "sudo" || h === "time" || h === "nice" || h === "nohup" || h === "exec" || h === "command" || h === "caffeinate") {
      a = a.slice(1);
      while (a.length > 0 && a[0].startsWith("-")) a = a.slice(1);
    } else if (h === "timeout") {
      a = a.slice(1);
      while (a.length > 0 && a[0].startsWith("-")) a = a.slice(1);
      a = a.slice(1); // the duration
    } else if (h === "npx" || h === "bunx" || h === "pnpx") {
      a = a.slice(1);
      while (a.length > 0 && a[0].startsWith("-")) a = a[0] === "-p" || a[0] === "--package" ? a.slice(2) : a.slice(1);
    } else if ((h === "pnpm" || h === "yarn") && (a[1] === "exec" || a[1] === "dlx")) a = a.slice(2);
    else if ((h === "uv" || h === "poetry" || h === "pipenv" || h === "pdm" || h === "hatch") && a[1] === "run") {
      a = a.slice(2);
      while (a.length > 0 && a[0].startsWith("-")) a = a.slice(1);
    } else if (h === "bundle" && a[1] === "exec") a = a.slice(2);
    else if (h === "dotenv" && a.includes("--")) a = a.slice(a.indexOf("--") + 1);
    else break;
  }
  return a;
}

const RX = {
  test: /(^|[:_-])(test|tests|spec|e2e|unit|integration|check-all)([:_-]|$)/,
  typecheck: /(^|[:_-])(typecheck|type-check|types|tsc|check-types|typescript)([:_-]|$)/,
  lint: /(^|[:_-])(lint|format|fmt|prettier|eslint|style|stylelint)([:_-]|$)/,
  build: /(^|[:_-])(build|compile|bundle|dist|package)([:_-]|$)/,
};

/** A package-script or make target name (`test:unit`, `typecheck`, `build`). */
function byScriptName(name: string): CommandCategory | undefined {
  const n = name.toLowerCase();
  if (RX.test.test(n)) return "test";
  if (RX.typecheck.test(n)) return "typecheck";
  if (RX.lint.test(n)) return "lint";
  if (RX.build.test(n)) return "build";
  if (n === "install" || n === "setup" || n === "bootstrap") return "install";
  return undefined;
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
  "buck", "xcodebuild", "turbo", "nx", "gcc", "g++", "clang", "clang++", "javac", "rustc", "dune",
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
  "bun", "lua", "Rscript", "julia", "osascript", "pwsh", "powershell",
]);
const PKG = new Set(["npm", "yarn", "pnpm", "bun"]);
const INSTALL_VERBS = new Set(["install", "i", "ci", "add", "remove", "rm", "uninstall", "update", "upgrade", "up", "link", "dedupe", "prune"]);

function classifyWords(w0: string[], depth: number): CommandCategory {
  const w = unwrap(w0);
  if (w.length === 0) return "other";
  const h = base(w[0]);
  const a1 = w[1];
  const a2 = w[2];

  // Shells running an inline command: classify the inline command.
  if ((h === "bash" || h === "sh" || h === "zsh") && a1 === "-c" && a2 !== undefined && depth < MAX_DEPTH) {
    return classifyText(a2, depth + 1);
  }

  if (h === "git" || h === "gh" || h === "hub" || h === "glab") return "git";

  if (PKG.has(h)) {
    if (a1 === undefined) return h === "yarn" || h === "bun" ? "install" : "other";
    if (a1 === "test" || a1 === "t" || a1 === "tst") return "test";
    if (INSTALL_VERBS.has(a1)) return "install";
    if (a1 === "run" || a1 === "run-script") return a2 ? (byScriptName(a2) ?? "script") : "other";
    if (a1 === "exec" || a1 === "x" || a1 === "dlx") return classifyWords(w.slice(2), depth);
    if (h === "bun" && /\.(m?[jt]sx?|cjs)$/.test(a1)) return "script";
    // `yarn build`, `pnpm lint`: an implicit run of a package script.
    return byScriptName(a1) ?? "script";
  }

  if (h === "pip" || h === "pip3" || h === "pipx" || h === "conda" || h === "mamba" || h === "brew" || h === "apt" ||
      h === "apt-get" || h === "apk" || h === "dnf" || h === "yum" || h === "gem" || h === "composer") {
    return a1 === "install" || a1 === "add" || a1 === "require" || a1 === "update" || a1 === "upgrade" || a1 === "uninstall" ||
      a1 === "remove" || a1 === "sync" ? "install" : "other";
  }
  if (h === "uv") return a1 === "pip" || a1 === "sync" || a1 === "add" || a1 === "remove" || a1 === "lock" ? "install" : "other";
  if (h === "poetry" || h === "pipenv" || h === "pdm") return a1 === "install" || a1 === "add" || a1 === "lock" || a1 === "sync" || a1 === "update" ? "install" : a1 === "build" ? "build" : "other";
  if (h === "bundle") return a1 === undefined || a1 === "install" || a1 === "update" || a1 === "add" ? "install" : "other";

  if (h === "python" || h === "python3" || h === "python2") {
    if (a1 === "-m" && a2) {
      const m = a2.split(".")[0];
      if (m === "pytest" || m === "unittest" || m === "nose2" || m === "tox") return "test";
      if (m === "mypy" || m === "pyright") return "typecheck";
      if (m === "ruff" || m === "flake8" || m === "pylint" || m === "black" || m === "isort") return "lint";
      if (m === "pip") return "install";
      if (m === "build") return "build";
      return "script";
    }
    return "script";
  }
  if (h === "node" || h === "tsx" || h === "deno" || h === "bun") {
    if (w.includes("--test")) return "test";
    if (h === "deno") {
      if (a1 === "test") return "test";
      if (a1 === "check") return "typecheck";
      if (a1 === "lint" || a1 === "fmt") return "lint";
      if (a1 === "compile") return "build";
      if (a1 === "install" || a1 === "add") return "install";
    }
    return "script";
  }

  if (h === "go") {
    if (a1 === "test") return "test";
    if (a1 === "vet" || a1 === "fmt") return "lint";
    if (a1 === "build") return "build";
    if (a1 === "get" || a1 === "install" || (a1 === "mod" && (a2 === "download" || a2 === "tidy"))) return "install";
    if (a1 === "run") return "script";
    return "other";
  }
  if (h === "cargo") {
    if (a1 === "test" || a1 === "nextest" || a1 === "bench") return "test";
    if (a1 === "check") return "typecheck";
    if (a1 === "clippy" || a1 === "fmt") return "lint";
    if (a1 === "build") return "build";
    if (a1 === "add" || a1 === "fetch" || a1 === "install" || a1 === "update") return "install";
    if (a1 === "run") return "script";
    return "other";
  }
  if (h === "dotnet" || h === "swift") {
    if (a1 === "test") return "test";
    if (a1 === "build" || a1 === "publish") return "build";
    if (a1 === "restore" || a1 === "add" || (h === "swift" && a1 === "package" && a2 === "resolve")) return "install";
    if (a1 === "format") return "lint";
    if (a1 === "run") return "script";
    return "other";
  }
  if (h === "mvn" || h === "mvnw" || h === "gradle" || h === "gradlew") {
    const goals = w.slice(1).filter((x) => !x.startsWith("-"));
    if (goals.some((g) => /(^|:)(test|check|verify|integrationTest)$/.test(g))) return "test";
    if (goals.some((g) => /(^|:)(lint|spotless\w*|checkstyle\w*|ktlint\w*)$/.test(g))) return "lint";
    if (goals.length === 0 || goals.some((g) => /(^|:)(build|compile|package|assemble|install|jar|bootJar)\w*$/.test(g))) return "build";
    if (goals.some((g) => /(dependencies|resolve)/.test(g))) return "install";
    return "other";
  }
  if (h === "make" || h === "just" || h === "task" || h === "rake" || h === "mix") {
    const targets = w.slice(1).filter((x) => !x.startsWith("-") && !ENV_ASSIGN.test(x));
    if (h === "mix" && targets[0] === "deps.get") return "install";
    let best: CommandCategory | undefined;
    for (const t of targets) {
      const c = t === "check" ? "test" : byScriptName(t);
      if (c && (best === undefined || RANK[c] < RANK[best])) best = c;
    }
    return best ?? (targets.length === 0 && h === "make" ? "build" : "other");
  }
  if (h === "tsc") return w.includes("-b") || w.includes("--build") ? "build" : "typecheck";
  if (h === "playwright" || h === "cypress") return a1 === "test" || a1 === "run" ? "test" : "other";
  if (h === "next" || h === "nuxt" || h === "astro" || h === "remix" || h === "svelte-kit" || h === "ng") {
    if (a1 === "build") return "build";
    if (a1 === "lint") return "lint";
    if (a1 === "test") return "test";
    return "other";
  }
  if (h === "vite" && a1 !== "build") return "other";
  if (h === "docker" || h === "podman") return a1 === "build" || (a1 === "compose" && a2 === "build") ? "build" : "other";

  if (TEST_BINS.has(h)) return "test";
  if (TYPECHECK_BINS.has(h)) return "typecheck";
  if (LINT_BINS.has(h)) return "lint";
  if (BUILD_BINS.has(h)) return "build";
  if (h === "test" || h === "[" || h === "[[") return "other";
  if (FILE_BINS.has(h)) return "file";
  if (SCRIPT_BINS.has(h)) return "script";
  // A path to something executable: ./run.sh, bin/setup, scripts/x.py.
  if (w[0].includes("/") || /\.(sh|py|rb|pl|js|mjs|cjs|ts)$/.test(h)) {
    return byScriptName(h.replace(/\.[a-z]+$/, "")) ?? "script";
  }
  return "other";
}

function classifyText(cmd: string, depth: number): CommandCategory {
  const segs = splitSegments(cmd.length > MAX_COMMAND_CHARS ? cmd.slice(0, MAX_COMMAND_CHARS) : cmd).slice(0, MAX_SEGMENTS);
  let best: CommandCategory | undefined;
  for (const s of segs) {
    const c = classifyWords(words(s), depth);
    if (best === undefined || RANK[c] < RANK[best]) best = c;
  }
  return best ?? "other";
}

/** The category of a Bash command. Never throws; unknown or empty input is "other". */
export function classifyCommand(command: unknown): CommandCategory {
  if (typeof command !== "string" || command.trim().length === 0) return "other";
  try {
    return classifyText(command, 0);
  } catch {
    return "other";
  }
}
