// `gman init` / uninstall proofs. Everything runs under temp HOME + GMAN_HOME
// directories; the real ~/.claude and ~/.gman are never read or written.
//   - running init twice changes no byte and never duplicates a hook
//   - the user's own settings (keys, order, indentation, foreign hooks) survive
//   - uninstall restores untouched files byte-for-byte, and otherwise removes
//     only GMAN's entries, leaving the user's later edits exactly as they made them
//   - existing telemetry config (shell / user / managed) is never taken over
//   - symlinked settings and CLAUDE_CONFIG_DIR are honored
//   - a failure before commit leaves every file exactly as it was
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { readManifest } from "../runtime/manifest.ts";
import { runInit, runInitUninstall, hookCommand, InitError } from "./init.ts";
import { RECORDER_VERSION } from "../cli/version.ts";
import { modify, applyEdits } from "jsonc-parser";
import { initChecks, receiverGapsPath } from "./doctor.ts";

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}
const sha = (p: string) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const read = (p: string) => fs.readFileSync(p, "utf8");
const gmanCount = (p: string) => {
  const doc = JSON.parse(read(p));
  let n = 0;
  for (const list of Object.values<any>(doc.hooks ?? {})) for (const g of list) for (const h of g.hooks ?? []) if (/\/\.gman\/bin\/current\/bin\/gman hook /.test(h.command)) n++;
  return n;
};

const USER_ORIGINAL = `{
    "permissions": {
        "allow": [
            "Bash(ls)"
        ]
    },
    "env": {
        "FOO": "bar"
    },
    "theme": "dark"
}
`;
const PROJECT_ORIGINAL = `{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": "echo mine" }]
      }
    ]
  },
  "model": "sonnet"
}
`;

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-init-"));
  let n = 0;
  const world = (opts: { userText?: string | null; projectText?: string | null } = {}) => {
    const root = path.join(tmp, `w${n++}`);
    const home = path.join(root, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true, mode: 0o755 });
    const userFile = path.join(home, ".claude", "settings.json");
    if (opts.userText !== null) fs.writeFileSync(userFile, opts.userText ?? USER_ORIGINAL);
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    if (opts.projectText) {
      fs.mkdirSync(path.join(repo, ".claude"));
      fs.writeFileSync(path.join(repo, ".claude", "settings.local.json"), opts.projectText);
    }
    const gmanParent = path.join(root, "g");
    fs.mkdirSync(gmanParent, { mode: 0o700 });
    const L: GmanLayout = ensureLayout(path.join(gmanParent, ".gman"));
    const artifact = path.join(root, "gman.js");
    fs.writeFileSync(artifact, `#!/usr/bin/env node\nif (process.argv[2] === "version") console.log(JSON.stringify({ recorder: ${JSON.stringify(RECORDER_VERSION)} }));\n`, { mode: 0o755 });
    const env = { HOME: home, PATH: process.env.PATH } as NodeJS.ProcessEnv;
    const init = (o: Partial<Parameters<typeof runInit>[0]> = {}) =>
      runInit({ L, env, cwd: o.cwd ?? fs.realpathSync(repo), artifactPath: artifact, version: RECORDER_VERSION, scope: "project", otel: true, start: false, __managedSources: [], ...o });
    return { root, home, userFile, repo: fs.realpathSync(repo), projectFile: path.join(fs.realpathSync(repo), ".claude", "settings.local.json"), L, env, init, artifact };
  };

  try {
    await check("init writes 7 hooks to the project and telemetry to user settings, preserving the user's formatting", async () => {
      const w = world({ projectText: PROJECT_ORIGINAL });
      const r = await w.init();
      assert.strictEqual(r.hooksAdded, 7);
      assert.strictEqual(r.otel.state, "user-settings");
      assert.strictEqual(gmanCount(w.projectFile), 7);
      const user = read(w.userFile);
      assert.ok(user.startsWith(USER_ORIGINAL.slice(0, USER_ORIGINAL.indexOf('"env"'))), "everything before env is byte-identical");
      assert.match(user, /\n {8}"OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http:\/\/127\.0\.0\.1:\d+\/v1\/logs"/, "new keys use the file's own 4-space indent");
      assert.match(user, /"OTEL_LOGS_EXPORT_INTERVAL": "1000"/, "1 s log export keeps otel inside the settlement window");
      const doc = JSON.parse(user);
      assert.strictEqual(doc.env.FOO, "bar");
      assert.strictEqual(doc.theme, "dark");
      assert.deepStrictEqual(Object.keys(doc), ["permissions", "env", "theme"], "key order unchanged");
      const proj = JSON.parse(read(w.projectFile));
      assert.strictEqual(proj.hooks.PreToolUse[0].hooks[0].command, "echo mine", "foreign hook kept, first");
      assert.strictEqual(proj.model, "sonnet");
      const cmd = hookCommand(process.execPath, path.join(w.L.currentLink, "bin", "gman"), "SessionStart");
      assert.ok(proj.hooks.SessionStart[0].hooks[0].command === cmd);
      assert.strictEqual(proj.hooks.SessionStart[0].hooks[0].async, true);
    });

    await check("init twice: no byte changes, no duplicate hooks", async () => {
      const w = world({ projectText: PROJECT_ORIGINAL });
      await w.init();
      const u1 = sha(w.userFile);
      const p1 = sha(w.projectFile);
      const r2 = await w.init();
      assert.strictEqual(r2.hooksAdded, 0);
      assert.strictEqual(sha(w.userFile), u1, "user settings unchanged by the second run");
      assert.strictEqual(sha(w.projectFile), p1, "project settings unchanged by the second run");
      assert.strictEqual(gmanCount(w.projectFile), 7);
    });

    await check("init over an older version updates the runtime, changes no settings, and uninstall still restores the originals", async () => {
      const w = world({ projectText: PROJECT_ORIGINAL });
      const [u0, p0] = [sha(w.userFile), sha(w.projectFile)];
      const pass = () => {};
      await w.init({ version: "0.1.0", selfTest: pass });
      const [u1, p1] = [sha(w.userFile), sha(w.projectFile)];
      fs.appendFileSync(w.artifact, "// next build\n");
      const r = await w.init();
      assert.strictEqual(r.upgradedFrom, "0.1.0");
      assert.strictEqual(path.basename(fs.realpathSync(w.L.currentLink)), RECORDER_VERSION);
      assert.deepStrictEqual([r.hooksAdded, sha(w.userFile), sha(w.projectFile)], [0, u1, p1]);
      await assert.rejects(w.init({ version: "0.1.0", selfTest: pass }), /a newer recorder/);
      await runInitUninstall({ L: w.L, cwd: w.repo, all: true, purge: false });
      assert.deepStrictEqual([sha(w.userFile), sha(w.projectFile)], [u0, p0]);
    });

    await check("an update that fails after the runtime is replaced keeps every enrollment, and uninstall still restores the originals", async () => {
      const w = world({ projectText: PROJECT_ORIGINAL });
      const [u0, p0] = [sha(w.userFile), sha(w.projectFile)];
      await w.init({ version: "0.1.0", selfTest: () => {} });
      const enrolled = readManifest(w.L.manifestPath)!.init;
      const other = path.join(w.root, "other");
      fs.mkdirSync(path.join(other, ".claude"), { recursive: true });
      execFileSync("git", ["init", "-q", other]);
      fs.writeFileSync(path.join(other, ".claude", "settings.local.json"), '{ "permissions": {,}');
      fs.appendFileSync(w.artifact, "// next build\n");
      await assert.rejects(w.init({ cwd: fs.realpathSync(other) }));
      assert.strictEqual(path.basename(fs.realpathSync(w.L.currentLink)), RECORDER_VERSION, "the failure came after the runtime was replaced");
      assert.deepStrictEqual(readManifest(w.L.manifestPath)!.init, enrolled, "scope, projects and file records are kept");
      const r = await w.init();
      assert.deepStrictEqual([r.otel.state, r.hooksAdded], ["user-settings", 0], "GMAN still recognizes its own telemetry settings and hooks");
      await runInitUninstall({ L: w.L, cwd: w.repo, all: true, purge: false });
      assert.deepStrictEqual([sha(w.userFile), sha(w.projectFile)], [u0, p0]);
    });

    await check("uninstall restores untouched files byte-for-byte; a file GMAN created is removed with its directory", async () => {
      const w = world({ projectText: null });
      const u0 = sha(w.userFile);
      await w.init();
      assert.ok(fs.existsSync(w.projectFile));
      const r = await runInitUninstall({ L: w.L, cwd: w.repo, all: false, purge: false });
      assert.strictEqual(sha(w.userFile), u0, "user settings byte-identical to the original");
      assert.ok(!fs.existsSync(w.projectFile), "project settings GMAN created are gone");
      assert.ok(!fs.existsSync(path.dirname(w.projectFile)), ".claude dir GMAN created is gone");
      assert.ok(r.runtimeRemoved);
      assert.deepStrictEqual(r.files.map((f) => f.result).sort(), ["deleted", "restored"]);
    });

    await check("uninstall after the user edited both files: only GMAN's entries leave; the user's edits stay exactly", async () => {
      const w = world({ projectText: PROJECT_ORIGINAL });
      await w.init();
      const fmt4 = { formattingOptions: { insertSpaces: true, tabSize: 4, eol: "\n" } };
      const fmt2 = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } };
      // The user adds a key to each file after init.
      fs.writeFileSync(w.userFile, applyEdits(read(w.userFile), modify(read(w.userFile), ["verbose"], true, fmt4)));
      fs.writeFileSync(w.projectFile, applyEdits(read(w.projectFile), modify(read(w.projectFile), ["cleanupPeriodDays"], 7, fmt2)));
      await runInitUninstall({ L: w.L, cwd: w.repo, all: false, purge: false });
      const expectUser = applyEdits(USER_ORIGINAL, modify(USER_ORIGINAL, ["verbose"], true, fmt4));
      const expectProject = applyEdits(PROJECT_ORIGINAL, modify(PROJECT_ORIGINAL, ["cleanupPeriodDays"], 7, fmt2));
      assert.strictEqual(read(w.userFile), expectUser, "user settings = original + the user's own edit, byte for byte");
      assert.strictEqual(read(w.projectFile), expectProject, "project settings = original + the user's own edit, byte for byte");
    });

    await check("a user-changed telemetry value is preserved on uninstall", async () => {
      const w = world();
      await w.init();
      const fmt = { formattingOptions: { insertSpaces: true, tabSize: 4, eol: "\n" } };
      fs.writeFileSync(w.userFile, applyEdits(read(w.userFile), modify(read(w.userFile), ["env", "OTEL_LOGS_EXPORTER"], "console", fmt)));
      const r = await runInitUninstall({ L: w.L, cwd: w.repo, all: false, purge: false });
      const doc = JSON.parse(read(w.userFile));
      assert.strictEqual(doc.env.OTEL_LOGS_EXPORTER, "console");
      assert.strictEqual(doc.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, undefined);
      assert.ok(r.files.some((f) => f.preservedEnv.includes("OTEL_LOGS_EXPORTER")));
    });

    await check("existing telemetry anywhere wins: shell, user settings, managed settings → hooks only, user file untouched", async () => {
      for (const variant of ["shell", "user", "managed"] as const) {
        const userText = variant === "user" ? USER_ORIGINAL.replace('"FOO": "bar"', '"OTEL_EXPORTER_OTLP_ENDPOINT": "https://collector.example"') : USER_ORIGINAL;
        const w = world({ userText });
        const u0 = sha(w.userFile);
        const managed = path.join(w.root, "managed-settings.json");
        fs.writeFileSync(managed, JSON.stringify({ env: { OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "https://corp.example" } }));
        const env = variant === "shell" ? { ...w.env, OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example" } : w.env;
        const r = await w.init({ env, __managedSources: variant === "managed" ? [{ label: "managed-settings.json", text: fs.readFileSync(managed, "utf8") }] : [] });
        assert.strictEqual(r.otel.state, "skipped", variant);
        assert.strictEqual(sha(w.userFile), u0, `${variant}: user settings untouched`);
        assert.strictEqual(gmanCount(w.projectFile), 7, `${variant}: hooks still installed`);
        assert.ok(!JSON.stringify(r).includes("collector.example") && !JSON.stringify(r).includes("corp.example"), "only key names are reported, never values");
      }
    });

    await check("a symlinked ~/.claude/settings.json stays a symlink; its target is edited and later restored exactly", async () => {
      const w = world({ userText: null });
      const dot = path.join(w.root, "dotfiles");
      fs.mkdirSync(dot);
      fs.writeFileSync(path.join(dot, "claude-settings.json"), USER_ORIGINAL);
      fs.symlinkSync(path.join(dot, "claude-settings.json"), w.userFile);
      await w.init();
      assert.ok(fs.lstatSync(w.userFile).isSymbolicLink(), "still a symlink after init");
      assert.match(read(path.join(dot, "claude-settings.json")), /OTEL_EXPORTER_OTLP_LOGS_ENDPOINT/);
      await runInitUninstall({ L: w.L, cwd: w.repo, all: false, purge: false });
      assert.ok(fs.lstatSync(w.userFile).isSymbolicLink(), "still a symlink after uninstall");
      assert.strictEqual(read(path.join(dot, "claude-settings.json")), USER_ORIGINAL);
    });

    await check("CLAUDE_CONFIG_DIR is honored; ~/.claude is left alone", async () => {
      const w = world();
      const u0 = sha(w.userFile);
      const alt = path.join(w.root, "alt-claude");
      fs.mkdirSync(alt);
      const r = await w.init({ env: { ...w.env, CLAUDE_CONFIG_DIR: alt } });
      assert.strictEqual(r.userSettingsFile, path.join(fs.realpathSync(alt), "settings.json"));
      assert.match(read(path.join(alt, "settings.json")), /OTEL_EXPORTER_OTLP_LOGS_ENDPOINT/);
      assert.strictEqual(sha(w.userFile), u0);
    });

    await check("two projects share one recorder; uninstall in one leaves the other enrolled", async () => {
      const w = world();
      const u0 = sha(w.userFile);
      await w.init();
      const repo2 = path.join(w.root, "repo2");
      fs.mkdirSync(repo2);
      execFileSync("git", ["init", "-q", repo2]);
      const r2 = await w.init({ cwd: fs.realpathSync(repo2) });
      assert.strictEqual(r2.hooksAdded, 7);
      assert.deepStrictEqual(readManifest(w.L.manifestPath)!.init!.projects.length, 2);
      const r = await runInitUninstall({ L: w.L, cwd: w.repo, all: false, purge: false });
      assert.ok(!r.runtimeRemoved);
      assert.deepStrictEqual(r.remainingProjects, [fs.realpathSync(repo2)]);
      assert.ok(!fs.existsSync(w.projectFile));
      assert.match(read(w.userFile), /OTEL_EXPORTER_OTLP_LOGS_ENDPOINT/, "telemetry stays while a project is enrolled");
      assert.strictEqual(gmanCount(path.join(fs.realpathSync(repo2), ".claude", "settings.local.json")), 7);
      await runInitUninstall({ L: w.L, cwd: fs.realpathSync(repo2), all: false, purge: false });
      assert.strictEqual(sha(w.userFile), u0, "last uninstall restores user settings exactly");
    });

    await check("uninstall from a directory that isn't enrolled refuses and changes nothing", async () => {
      const w = world();
      await w.init();
      const other = path.join(w.root, "other");
      fs.mkdirSync(other);
      const before = [sha(w.userFile), sha(w.projectFile)];
      await assert.rejects(() => runInitUninstall({ L: w.L, cwd: other, all: false, purge: false }), InitError);
      assert.deepStrictEqual([sha(w.userFile), sha(w.projectFile)], before);
    });

    await check("malformed project settings: refuse before writing anything", async () => {
      const w = world({ projectText: "{ not json" });
      const u0 = sha(w.userFile);
      await assert.rejects(() => w.init(), /not valid JSON/);
      assert.strictEqual(sha(w.userFile), u0);
      assert.strictEqual(read(w.projectFile), "{ not json");
      assert.ok(!readManifest(w.L.manifestPath)?.init);
    });

    await check("a failure before commit rolls every file back to its exact prior bytes; a re-run then succeeds", async () => {
      const w = world({ projectText: PROJECT_ORIGINAL });
      const u0 = sha(w.userFile);
      const p0 = sha(w.projectFile);
      await assert.rejects(() => w.init({ __failBeforeCommit: true }), /injected failure/);
      assert.strictEqual(sha(w.userFile), u0);
      assert.strictEqual(sha(w.projectFile), p0);
      assert.ok(!readManifest(w.L.manifestPath)?.init);
      assert.ok(!fs.existsSync(path.join(w.L.stateDir, "init-journal.json")), "journal cleared after rollback");
      const r = await w.init();
      assert.strictEqual(r.hooksAdded, 7);
    });

    await check("--no-otel never touches user settings", async () => {
      const w = world();
      const u0 = sha(w.userFile);
      const r = await w.init({ otel: false });
      assert.strictEqual(r.otel.state, "skipped");
      assert.strictEqual(sha(w.userFile), u0);
      assert.strictEqual(gmanCount(w.projectFile), 7);
    });

    await check("user scope puts hooks in user settings; a later project install is refused (no double capture)", async () => {
      const w = world();
      await w.init({ scope: "user" });
      assert.strictEqual(gmanCount(w.userFile), 7);
      assert.ok(!fs.existsSync(w.projectFile));
      await assert.rejects(() => w.init({ scope: "project" }), /user scope/);
      const u = await runInitUninstall({ L: w.L, cwd: w.repo, all: false, purge: false });
      assert.ok(u.runtimeRemoved);
      assert.strictEqual(read(w.userFile), USER_ORIGINAL);
    });

    await check("the loopback secret never appears in init's result", async () => {
      const w = world();
      const r = await w.init();
      const secret = JSON.parse(fs.readFileSync(path.join(w.L.stateDir, "otlp-secret.json"), "utf8")).secret;
      assert.ok(!JSON.stringify(r).includes(secret));
    });

    await check("the shared .claude/settings.json is never touched; git status of the hooks file is reported", async () => {
      const w = world();
      fs.mkdirSync(path.join(w.repo, ".claude"));
      const shared = path.join(w.repo, ".claude", "settings.json");
      fs.writeFileSync(shared, PROJECT_ORIGINAL);
      const s0 = sha(shared);
      execFileSync("git", ["config", "core.excludesFile", os.devNull], { cwd: w.repo }); // independent of this machine's global ignores
      const r = await w.init();
      assert.strictEqual(r.hooksFile, w.projectFile);
      assert.strictEqual(r.hooksFileGit, "not-ignored");
      assert.strictEqual(sha(shared), s0, "shared settings byte-identical");
      fs.writeFileSync(path.join(w.repo, ".gitignore"), ".claude/settings.local.json\n");
      assert.strictEqual((await w.init()).hooksFileGit, "ignored");
      await runInitUninstall({ L: w.L, cwd: w.repo, all: false, purge: false });
      assert.strictEqual(sha(shared), s0);
    });

    await check("a project settings symlink pointing outside the project is refused before anything is written", async () => {
      const w = world();
      const outside = path.join(w.root, "elsewhere.json");
      fs.mkdirSync(path.join(w.repo, ".claude"));
      fs.symlinkSync(outside, path.join(w.repo, ".claude", "settings.local.json"));
      const u0 = sha(w.userFile);
      await assert.rejects(() => w.init(), /points outside the project/);
      assert.ok(!fs.existsSync(outside), "nothing created at the symlink's target");
      assert.strictEqual(sha(w.userFile), u0, "user settings untouched");
      fs.rmSync(path.join(w.repo, ".claude"), { recursive: true });
      fs.symlinkSync(w.root, path.join(w.repo, ".claude"));
      await assert.rejects(() => w.init(), /points outside the project/);
    });

    await check("uninstall removes the raw payloads (they can hold content) and keeps the recorded sessions", async () => {
      const w = world();
      await w.init();
      fs.writeFileSync(path.join(w.L.rawDir, "payload.json"), "{}", { mode: 0o600 });
      fs.writeFileSync(path.join(w.L.journalDir, "segment.ndjson"), "{}\n", { mode: 0o600 });
      fs.mkdirSync(path.join(w.L.root, "sessions"), { mode: 0o700 });
      fs.writeFileSync(path.join(w.L.root, "sessions", "s1.jsonl"), "{}\n", { mode: 0o600 });
      fs.writeFileSync(path.join(w.L.outboxDir, "outbox.log"), "", { mode: 0o600 });
      const r = await runInitUninstall({ L: w.L, cwd: w.repo, all: false, purge: false });
      assert.ok(r.runtimeRemoved && r.rawRemoved);
      assert.strictEqual(r.purged, 0);
      assert.ok(!fs.existsSync(w.L.rawDir) && !fs.existsSync(w.L.journalDir), "raw store and journal gone");
      assert.ok(fs.existsSync(path.join(w.L.root, "sessions", "s1.jsonl")), "sessions kept");
      assert.ok(fs.existsSync(w.L.outboxDir), "stripped records waiting for delivery kept");
    });

    await check("init refuses to take over an install made by `gman install`", async () => {
      const w = world();
      await w.init();
      const m = readManifest(w.L.manifestPath)!;
      const { init: _i, ...rest } = m;
      fs.writeFileSync(w.L.manifestPath, JSON.stringify({ ...rest, settings: { settings_path: path.join(w.repo, ".claude", "settings.local.json"), header_fingerprint: "sha256:" + "a".repeat(64), hook_command_fingerprint: "sha256:" + "b".repeat(64) } }, null, 2), { mode: 0o600 });
      await assert.rejects(() => w.init(), /gman install/);
    });

    await check("doctor bounds a downtime window by the dead recorder's last heartbeat and the restart", async () => {
      const w = world();
      await w.init();
      const init = readManifest(w.L.manifestPath)!.init!;
      const gaps = (env = w.env) => initChecks(w.L, init, env, "gman", []).find((c) => c.label === "gaps");
      const t0 = Date.UTC(2026, 0, 1, 10, 0, 0);
      fs.writeFileSync(receiverGapsPath(w.L), JSON.stringify({ at_ms: t0 + 9000, last_alive_ms: t0 + 4000 }) + "\n" + JSON.stringify({ at_ms: t0 + 45000, last_alive_ms: t0 + 4000 }) + "\n", { mode: 0o600 });
      // Still down: the window stays open and doctor fails with a fix.
      const down = gaps()!;
      assert.strictEqual(down.status, "fail");
      assert.match(down.detail, /between 2026-01-01T10:00:04Z \(last seen alive\) and now \(still down\); 2 restart attempt/);
      assert.ok(down.fix);
      // Restarted: the window closes at the new recorder's start.
      const token = "ab12";
      fs.writeFileSync(path.join(w.L.root, "daemon.pid"), JSON.stringify({ pid: process.pid, token, startedMs: t0 + 46000 }), { mode: 0o600 });
      fs.writeFileSync(path.join(w.L.root, "heartbeat.json"), JSON.stringify({ pid: process.pid, token, updatedMs: Date.now(), receiverListening: true, receiverPort: 1 }), { mode: 0o600 });
      const up = gaps()!;
      assert.strictEqual(up.status, "warn");
      assert.match(up.detail, /between 2026-01-01T10:00:04Z \(last seen alive\) and 2026-01-01T10:00:46Z \(restart\)/);
      // A gap line without a heartbeat falls back to the moment a hook noticed.
      fs.writeFileSync(receiverGapsPath(w.L), JSON.stringify({ at_ms: t0 + 30000 }) + "\n", { mode: 0o600 });
      assert.match(gaps()!.detail, /between 2026-01-01T10:00:30Z \(first noticed\)/);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\ninit: ${passed} checks passed`);
};
