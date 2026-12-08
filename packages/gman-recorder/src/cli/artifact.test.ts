// Built-artifact proofs: the shipped `gman` executable
// (dist/gman.js, produced by the real build) must be the recorder dispatcher —
// exercised as a subprocess, not the in-process function. Covers the package
// boundary the unit tests miss.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { RECORDER_VERSION } from "./version.ts";

const pkgRoot = path.resolve(import.meta.dirname, "../..");
const KEY = "gman_live_ABCDEFGH1234567890";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}
function gman(args: string[], home: string, input?: string, cwd?: string): Run {
  try {
    // cwd defaults to pkgRoot for read-only verbs; repo-scoped verbs (install/
    // uninstall) must pass an isolated temp repo so the real repo is never touched.
    const stdout = execFileSync("node", [path.join(pkgRoot, "dist", "gman.js"), ...args], {
      cwd: cwd ?? pkgRoot,
      env: { ...process.env, GMAN_HOME: home },
      encoding: "utf8",
      input,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (e: any) {
    return { code: typeof e.status === "number" ? e.status : 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
  }
}

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-artifact-"));
  let n = 0;
  const home = () => {
    const parent = path.join(tmp, `h${n++}`);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 }); // GMAN_HOME's parent must exist
    return path.join(parent, ".gman");
  };
  try {
    // Build the real shipped artifact first.
    execFileSync("node", ["scripts/build.mjs"], { cwd: pkgRoot, stdio: ["ignore", "ignore", "pipe"] });
    assert.ok(fs.existsSync(path.join(pkgRoot, "dist", "gman.js")), "artifact built");

    check("built gman version → dispatcher output, exit 0 (not the old hooks CLI)", () => {
      const r = gman(["version"], home());
      assert.strictEqual(r.code, 0, r.stderr);
      assert.match(r.stdout, /claude-code\/observed-2\.1\.167/);
      assert.match(r.stdout, /gman\.activity\.v1/);
    });

    check("built gman version --json → valid JSON with the version report", () => {
      const r = gman(["version", "--json"], home());
      assert.strictEqual(r.code, 0);
      // Gateway compat is evidence-based; a fresh home has a loopback target.
      assert.strictEqual(JSON.parse(r.stdout.trim()).gateway_compat, "local-only (no gateway configured)");
    });

    check("built gman auth status / forwarding status / status / doctor → exit 0 via the dispatcher", () => {
      const h = home();
      assert.strictEqual(gman(["auth", "status"], h).code, 0);
      assert.match(gman(["forwarding", "status"], h).stdout, /disabled \(source: default\)/);
      const st = gman(["status"], h);
      assert.strictEqual(st.code, 0);
      assert.match(st.stdout, /capture:\s+not running/); // never falsely "healthy"
      assert.match(st.stdout, /delivery: local -> loopback/);
      assert.strictEqual(gman(["doctor"], h).code, 0);
    });

    check("built gman auth login --stdin enrolls; status masks; no key in output", () => {
      const h = home();
      const login = gman(["auth", "login", "--stdin"], h, KEY + "\n");
      assert.strictEqual(login.code, 0, login.stderr);
      const status = gman(["auth", "status"], h);
      assert.match(status.stdout, /credential: file/);
      assert.ok(!(login.stdout + login.stderr + status.stdout).includes(KEY), "raw key never printed by the built binary");
    });

    check("built gman rejects unknown verbs (2), lifecycle verbs pending (3), extra args (2)", () => {
      const h = home();
      assert.strictEqual(gman(["frobnicate"], h).code, 2);
      assert.strictEqual(gman(["start"], h).code, 3);
      assert.strictEqual(gman(["doctor", "extra"], h).code, 2);
      assert.strictEqual(gman([], h).code, 2); // no args → usage
    });

    check("built gman surfaces corrupt managed state as the managed-runtime exit code (3)", () => {
      const h = home();
      gman(["forwarding", "enable"], h); // a MUTATING verb builds the managed tree
      fs.writeFileSync(path.join(h, "bin", "current"), "not-a-symlink"); // corrupt the pointer
      const st = gman(["status"], h);
      assert.strictEqual(st.code, 3, "corruption != absence");
      assert.match(st.stdout, /CORRUPT/);
      const doc = gman(["doctor"], h);
      assert.strictEqual(doc.code, 3);
      assert.match(doc.stdout, /install:\s+corrupt/);
    });

    // ---------- reproductions of the entrypoint boundary defects ----------
    check("R-tty: non-TTY `auth login` without --stdin refuses (exit 2); no home created", () => {
      const h = home();
      const r = gman(["auth", "login"], h, "gman_live_ABCDEFGH1234567890\n"); // piped, no --stdin, no TTY
      assert.strictEqual(r.code, 2);
      assert.ok(!fs.existsSync(h), "no managed home created on a refused login");
    });

    check("R-parse: an invalid command creates no state (exit 2)", () => {
      const h = home();
      assert.strictEqual(gman(["frobnicate"], h).code, 2);
      assert.ok(!fs.existsSync(h), "invalid command did not create GMAN_HOME");
      assert.strictEqual(gman(["doctor", "extra"], h).code, 2);
      assert.ok(!fs.existsSync(h), "extra-arg command did not create GMAN_HOME");
    });

    check("R-readonly: read-only commands create no state (exit 0)", () => {
      const h = home();
      assert.strictEqual(gman(["auth", "status"], h).code, 0);
      assert.strictEqual(gman(["status"], h).code, 0);
      assert.strictEqual(gman(["version"], h).code, 0);
      assert.ok(!fs.existsSync(h), "read-only commands did not create GMAN_HOME");
    });

    check("R-interp: a valid launcher without a recorded interpreter is corrupt (exit 3)", () => {
      const h = home();
      gman(["forwarding", "enable"], h); // builds the tree, no runtime.json
      const vbin = path.join(h, "bin", "versions", "1.0.0", "bin");
      fs.mkdirSync(vbin, { recursive: true });
      fs.writeFileSync(path.join(vbin, "gman"), "#!/usr/bin/env node\n", { mode: 0o755 });
      fs.symlinkSync(path.join("versions", "1.0.0"), path.join(h, "bin", "current")); // valid launcher, no interpreter authority
      const st = gman(["status"], h);
      assert.strictEqual(st.code, 3, "missing interpreter authority is not 'installed'");
      const doc = gman(["doctor"], h);
      assert.strictEqual(doc.code, 3);
      assert.match(doc.stdout, /install:\s+corrupt/);
    });

    check("R-dupflags: duplicate flags are rejected (exit 2)", () => {
      const h = home();
      assert.strictEqual(gman(["version", "--json", "--json"], h).code, 2);
      assert.strictEqual(gman(["status", "--json", "--json"], h).code, 2);
      assert.strictEqual(gman(["auth", "login", "--stdin", "--stdin"], h, "k\n").code, 2);
      assert.ok(!fs.existsSync(h), "rejected duplicate-flag commands created no state");
    });

    check("R-grammar: help/pending verbs reject trailing arguments (exit 2)", () => {
      const h = home();
      assert.strictEqual(gman(["help", "extra"], h).code, 2);
      assert.strictEqual(gman(["install", "unexpected"], h).code, 2); // rejected by the exact grammar
      assert.strictEqual(gman(["start", "unexpected"], h).code, 2); // not the pending handler
      assert.strictEqual(gman(["start"], h).code, 3); // bare pending verb still exits 3
      assert.ok(!fs.existsSync(h), "grammar-rejected commands created no state");
    });

    check("R-symlink-home: built gman hook never writes through a symlinked GMAN_HOME", () => {
      const parent = path.join(tmp, `sh${n++}`);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const outside = path.join(parent, "outside");
      fs.mkdirSync(outside, { mode: 0o700 });
      const link = path.join(parent, ".gman");
      fs.symlinkSync(outside, link); // GMAN_HOME is a symlink to an external dir
      const r = gman(["hook", "SessionStart"], link, JSON.stringify({ hook_event_name: "SessionStart", session_id: "x", source: "startup" }));
      assert.strictEqual(r.code, 0, "fail-open: still exits 0");
      assert.deepStrictEqual(fs.readdirSync(outside), [], "NOTHING written through the symlinked root (no node-seed, no journal)");
      // pipeline refuses the unsafe root loudly (it is not fail-open)
      assert.strictEqual(gman(["pipeline", "--once"], link).code, 3);
    });

    check("R-symlink-lock: stop/uninstall never create a .writer-lock through a symlinked GMAN_HOME", () => {
      const parent = path.join(tmp, `sl${n++}`);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const outside = path.join(parent, "victim");
      fs.mkdirSync(outside, { mode: 0o700 });
      const link = path.join(parent, ".gman");
      fs.symlinkSync(outside, link);
      // stop: refuses (exit 3) with the external target byte-for-byte untouched
      const st = gman(["stop"], link);
      assert.strictEqual(st.code, 3, "stop refuses an unsafe root");
      assert.deepStrictEqual(fs.readdirSync(outside), [], "no .writer-lock (or anything) through the symlink on stop");
      // uninstall: same rule
      const un = gman(["uninstall"], link);
      assert.notStrictEqual(un.code, 0, "uninstall refuses an unsafe root");
      assert.deepStrictEqual(fs.readdirSync(outside), [], "no writes through the symlink on uninstall");
    });

    check("R-rotated-segment: built gman hook never appends through a symlinked records.log.NNNN", () => {
      // otherwise-safe home: 0700 root + journal, a legitimate 0600 base segment
      const parent = path.join(tmp, `rs${n++}`);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const h = path.join(parent, ".gman");
      fs.mkdirSync(h, { mode: 0o700 });
      fs.mkdirSync(path.join(h, "journal"), { mode: 0o700 });
      fs.writeFileSync(path.join(h, "journal", "records.log"), "", { mode: 0o600 });
      // the reproduced escape: a rotated segment symlinked to an external file
      const outside = path.join(parent, "victim");
      fs.writeFileSync(outside, "12345678", { mode: 0o600 }); // 8 bytes
      fs.symlinkSync(outside, path.join(h, "journal", "records.log.0001"));
      const r = gman(["hook", "SessionStart"], h, JSON.stringify({ hook_event_name: "SessionStart", session_id: "x", source: "startup" }));
      assert.strictEqual(r.code, 0, "fail-open: still exits 0");
      assert.strictEqual(fs.statSync(outside).size, 8, "external file NOT grown through the rotated-segment symlink");
      assert.strictEqual(fs.statSync(path.join(h, "journal", "records.log")).size, 0, "capture declined entirely (unsafe journal set)");
    });

    check("E2E acceptance: install → start → OTLP 401/200 → proven → rotate → finalize → stop → uninstall", () => {
      const h = home();
      const repo = path.join(tmp, `acc${n++}`);
      fs.mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "trunk"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
      const emptyEx = path.join(repo, ".git", "empty-excludes");
      fs.writeFileSync(emptyEx, "");
      execFileSync("git", ["config", "core.excludesFile", emptyEx], { cwd: repo });
      fs.writeFileSync(path.join(repo, "README.md"), "x\n");
      execFileSync("git", ["add", "."], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      const readPidOf = () => {
        try {
          return JSON.parse(fs.readFileSync(path.join(h, "daemon.pid"), "utf8")).pid as number;
        } catch {
          return undefined;
        }
      };
      const reap = () => {
        // guaranteed teardown: SIGTERM → bounded wait → SIGKILL; never leak a daemon
        const pid = readPidOf();
        if (!pid) return;
        try { process.kill(pid, "SIGTERM"); } catch { return; }
        const deadline = Date.now() + 2000;
        const gate = new Int32Array(new SharedArrayBuffer(4));
        while (Date.now() < deadline) {
          try { process.kill(pid, 0); } catch { return; }
          Atomics.wait(gate, 0, 0, 50);
        }
        try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      };
      const curl = (args: string[]) => {
        try {
          return execFileSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "3", ...args], { encoding: "utf8" }).trim();
        } catch {
          return "000";
        }
      };
      try {
        assert.strictEqual(gman(["install"], h, undefined, repo).code, 0);
        const localOf = () => JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
        const endpoint: string = localOf().env.OTEL_EXPORTER_OTLP_ENDPOINT;
        const secret1: string = (localOf().env.OTEL_EXPORTER_OTLP_HEADERS as string).split("=").slice(1).join("=");
        assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/, "endpoint bound to the allocated loopback port");

        const st = gman(["start"], h, undefined, repo);
        assert.strictEqual(st.code, 0, st.stderr);
        assert.match(st.stdout, /daemon started \(pid \d+\) receiver :\d+/);
        const status1 = gman(["status"], h, undefined, repo);
        assert.match(status1.stdout, /capture:\s+running \(receiver listening :\d+\)/, "truthful running claim");

        // hybrid OTLP path, live: 401 without the secret, 200 with it (real ingest)
        assert.strictEqual(curl(["-X", "POST", `${endpoint}/v1/logs`, "-H", "content-type: application/json", "-d", '{"resourceLogs":[]}']), "401");
        assert.strictEqual(curl(["-X", "POST", `${endpoint}/v1/logs`, "-H", "content-type: application/json", "-H", `x-gman-local-secret: ${secret1}`, "-d", '{"resourceLogs":[]}']), "200");
        const doc1 = gman(["doctor"], h, undefined, repo);
        assert.match(doc1.stdout, /otlp:\s+configured \(loopback :\d+\) — proven \(current daemon\)/, "ingest-proven, current-daemon-bound");

        // Regression: reinstall while the daemon is live preserves the secret —
        // the exact reproduced defect (secret changed, old=200/new=401) must not recur.
        const re = gman(["install"], h, undefined, repo);
        assert.strictEqual(re.code, 0, re.stderr);
        const secretAfterReinstall: string = (localOf().env.OTEL_EXPORTER_OTLP_HEADERS as string).split("=").slice(1).join("=");
        assert.strictEqual(secretAfterReinstall, secret1, "reinstall did not rotate the header");
        assert.strictEqual(curl(["-X", "POST", `${endpoint}/v1/logs`, "-H", "content-type: application/json", "-H", `x-gman-local-secret: ${secret1}`, "-d", '{"resourceLogs":[]}']), "200", "live capture still authenticates after reinstall");

        // staged rotation against the live daemon (dual-slot verified by probes)
        const rot = gman(["rotate-secret"], h, undefined, repo);
        assert.strictEqual(rot.code, 0, rot.stderr);
        assert.match(rot.stdout, /rotation staged: old\+new accepted \(verified live\)/);
        const secret2: string = (localOf().env.OTEL_EXPORTER_OTLP_HEADERS as string).split("=").slice(1).join("=");
        assert.notStrictEqual(secret2, secret1, "header switched to the new secret");
        assert.ok(!rot.stdout.includes(secret1) && !rot.stdout.includes(secret2), "no secret in rotation output");

        // finalize before real new-secret traffic → refused (probes proved nothing)
        const early = gman(["rotate-secret", "--finalize"], h, undefined, repo);
        assert.notStrictEqual(early.code, 0, "finalize without real traffic must fail");
        // one real ingested event with the new secret → finalize passes and old is revoked live
        assert.strictEqual(curl(["-X", "POST", `${endpoint}/v1/logs`, "-H", "content-type: application/json", "-H", `x-gman-local-secret: ${secret2}`, "-d", '{"resourceLogs":[]}']), "200");
        const fin = gman(["rotate-secret", "--finalize"], h, undefined, repo);
        assert.strictEqual(fin.code, 0, fin.stderr);
        assert.strictEqual(curl(["-X", "POST", `${endpoint}/v1/logs`, "-H", "content-type: application/json", "-H", `x-gman-local-secret: ${secret1}`, "-d", '{"resourceLogs":[]}']), "401", "old secret revoked LIVE");
        assert.strictEqual(curl(["-X", "POST", `${endpoint}/v1/logs`, "-H", "content-type: application/json", "-H", `x-gman-local-secret: ${secret2}`, "-d", '{"resourceLogs":[]}']), "200", "new secret serves");

        const stop = gman(["stop"], h, undefined, repo);
        assert.strictEqual(stop.code, 0, stop.stderr);
        const deadline = Date.now() + 3000;
        const gate = new Int32Array(new SharedArrayBuffer(4));
        while (Date.now() < deadline && readPidOf() !== undefined) Atomics.wait(gate, 0, 0, 100);
        assert.strictEqual(gman(["uninstall"], h, undefined, repo).code, 0);
        assert.ok(!fs.existsSync(path.join(h, "bin")), "runtime removed after the full lifecycle");
      } finally {
        reap();
      }
      assert.strictEqual(readPidOf(), undefined, "no daemon leaked");
    });

    check("E2E: built gman install/uninstall round-trip in an isolated repo (no secret printed)", () => {
      const h = home();
      // isolated temp git repo — the real repo is never the cwd for install/uninstall
      const repo = path.join(tmp, `repo${n++}`);
      fs.mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "trunk"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
      const emptyExcludes = path.join(repo, ".git", "empty-excludes");
      fs.writeFileSync(emptyExcludes, "");
      execFileSync("git", ["config", "core.excludesFile", emptyExcludes], { cwd: repo }); // hermetic: ignore the user's global gitignore
      fs.writeFileSync(path.join(repo, "README.md"), "x\n");
      execFileSync("git", ["add", "."], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      const inst = gman(["install"], h, undefined, repo);
      assert.strictEqual(inst.code, 0, inst.stderr);
      assert.ok(inst.stdout.includes(`installed ${RECORDER_VERSION} `), inst.stdout);
      assert.match(inst.stdout, /capture:\s+not running/, "install does not claim a running capture");
      const localPath = path.join(repo, ".claude", "settings.local.json");
      const local = JSON.parse(fs.readFileSync(localPath, "utf8"));
      const header = local.env.OTEL_EXPORTER_OTLP_HEADERS as string;
      assert.match(header, /^x-gman-local-secret=/);
      const secret = header.split("=")[1];
      assert.ok(!inst.stdout.includes(secret) && !inst.stderr.includes(secret), "secret never printed");
      assert.strictEqual(fs.statSync(localPath).mode & 0o777, 0o600, "local settings is 0600");
      const shared = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.json"), "utf8"));
      assert.ok(Object.keys(shared.hooks).length > 0, "hooks installed");
      assert.ok(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8").includes(".claude/settings.local.json"));
      // the installed launcher is itself the dispatcher
      const launcher = path.join(h, "bin", "current", "bin", "gman");
      const launched = execFileSync("node", [launcher, "version", "--json"], { encoding: "utf8", env: { ...process.env, GMAN_HOME: h } });
      assert.strictEqual(JSON.parse(launched.trim()).recorder, RECORDER_VERSION);
      // the exact installed hook path captures: pipe a payload through the launcher
      const hookPayload = JSON.stringify({ hook_event_name: "SessionStart", session_id: "e2e", source: "startup" });
      execFileSync("node", [launcher, "hook", "SessionStart"], { input: hookPayload, env: { ...process.env, GMAN_HOME: h } });
      const journalFile = path.join(h, "journal", "records.log");
      assert.ok(fs.existsSync(journalFile), "installed hook wrote to the managed journal");
      assert.ok(fs.readFileSync(journalFile, "utf8").includes("SessionStart"), "payload captured");
      // one pipeline pass settles it (loopback delivery)
      const pipe = gman(["pipeline", "--once"], h, undefined, repo);
      assert.strictEqual(pipe.code, 0, pipe.stderr);
      assert.match(pipe.stdout, /pipeline: finalized \d+; delivery: ready -> loopback/);
      // reinstall is idempotent-safe (runtime reused, settings replaced)
      assert.strictEqual(gman(["install"], h, undefined, repo).code, 0);

      const un = gman(["uninstall"], h, undefined, repo);
      assert.strictEqual(un.code, 0, un.stderr);
      const afterLocal = JSON.parse(fs.readFileSync(localPath, "utf8"));
      assert.ok(!afterLocal.env?.OTEL_EXPORTER_OTLP_HEADERS, "header removed");
      assert.ok(!fs.existsSync(path.join(h, "bin")), "managed bin removed");
      assert.ok(fs.existsSync(path.join(h, "journal")), "captured evidence preserved without --purge");
      // uninstall on an absent home is a clean no-op that creates nothing
      const h2 = home();
      const un2 = gman(["uninstall"], h2, undefined, repo);
      assert.strictEqual(un2.code, 0);
      assert.match(un2.stdout, /nothing installed/);
      assert.ok(!fs.existsSync(h2), "uninstall created no state");
    });

    check("R-pty: `auth login --stdin` on a real TTY (pseudo-terminal) refuses; no enrollment", () => {
      const h = home();
      const child = ["node", "dist/gman.js", "auth", "login", "--stdin"];
      // `script` allocates a PTY so process.stdin.isTTY is true inside the child.
      // BSD/macOS: positional command, exit code propagates. util-linux/Ubuntu:
      // `-c <cmd>` runs a command string and `-e` returns the child's exit code.
      const args = process.platform === "darwin" ? ["-q", "/dev/null", ...child] : ["-q", "-e", "-c", child.join(" "), "/dev/null"];
      let res: { code: number | string; out: string };
      try {
        const so = execFileSync("script", args, { cwd: pkgRoot, env: { ...process.env, GMAN_HOME: h }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 });
        res = { code: 0, out: so };
      } catch (e: any) {
        if (e.code === "ENOENT") {
          // This is a mandatory security proof: fail in CI rather than skip silently.
          if (process.env.CI) throw new Error("mandatory PTY proof cannot run: the `script` PTY tool is unavailable in CI");
          console.log("  SKIP  (no `script` PTY tool; local, non-CI)");
          return;
        }
        res = { code: typeof e.status === "number" ? e.status : e.code, out: (e.stdout?.toString() ?? "") + (e.stderr?.toString() ?? "") };
      }
      assert.ok(!fs.existsSync(path.join(h, "credentials.json")), "no enrollment from a TTY --stdin");
      assert.match(res.out, /interactive terminal/, "refused as an interactive terminal");
      assert.strictEqual(res.code, 2, "refused with exit 2 on every supported platform");
    });

    console.log(`\nartifact: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
