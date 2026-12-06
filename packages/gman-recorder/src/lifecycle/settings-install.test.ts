// Settings + secret + Claude Code hook proofs: a validated,
// recoverable transaction. Covers happy round-trip, fingerprints-only manifest,
// user-modified preservation, foreign-hook preservation, validate-before-mutate,
// hostile-path shell safety, upgrade-safe stable launcher, transaction rollback,
// and canonical/no-follow uninstall authority.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { computeDirChecksum } from "./promote.ts";
import { readManifest, writeManifest } from "../runtime/manifest.ts";
import { resolveMainCheckoutSettings } from "../settings/resolve-settings-path.ts";
import { installManagedRuntime } from "./managed-runtime.ts";
import { CLAUDE_CODE_ADAPTER } from "../adapter/registry.ts";
import { installSettings, uninstallSettings, recoverSettingsInstall, SettingsInstallError } from "./settings-install.ts";
import { planRemoveOtlpHeader } from "../settings/secret-placement.ts";
import { shellJoin } from "../settings/shell-quote.ts";

const fp = (b: Buffer): string => "sha256:" + createHash("sha256").update(b).digest("hex");

const git = (a: string[], cwd: string) => execFileSync("git", a, { cwd, stdio: "ignore" });
const SECRET = "LOOPBACK_SECRET_VALUE_123";
const stableLauncher = (L: GmanLayout) => path.join(L.currentLink, "bin", "gman");
const shArgv = (cmd: string) => execFileSync("sh", ["-c", `for a in ${cmd}; do printf '%s\\n' "$a"; done`], { encoding: "utf8" }).replace(/\n$/, "").split("\n");

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

let seq = 0;
function stage(L: GmanLayout, tag: string) {
  const dir = path.join(L.stagingDir, `stage.${seq++}`);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "gman"), `#!/usr/bin/env node\nconsole.log('${tag}')\n`, { mode: 0o755 });
  fs.chmodSync(path.join(dir, "bin", "gman"), 0o755);
  fs.writeFileSync(path.join(dir, "package.json"), `{"tag":"${tag}"}\n`);
  return { dir, sum: computeDirChecksum(dir) };
}
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, "utf8"));

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-si-"));
  let n = 0;
  function makeRepo(base: string) {
    const repo = path.join(base, "repo");
    fs.mkdirSync(repo, { recursive: true });
    git(["init", "-q", "-b", "trunk"], repo);
    git(["config", "user.email", "t@t"], repo);
    git(["config", "user.name", "t"], repo);
    const empty = path.join(base, "empty");
    fs.writeFileSync(empty, "");
    git(["config", "core.excludesFile", empty], repo);
    fs.writeFileSync(path.join(repo, "README.md"), "x\n");
    git(["add", "."], repo);
    git(["commit", "-q", "-m", "init"], repo);
    fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
    return repo;
  }
  async function scene(homeDirName = "home") {
    const base = path.join(tmp, `c${n++}`);
    const repo = makeRepo(base);
    const gmanParent = path.join(base, homeDirName);
    fs.mkdirSync(gmanParent, { recursive: true, mode: 0o700 });
    const L = ensureLayout(path.join(gmanParent, ".gman"));
    const s = stage(L, "v1");
    await installManagedRuntime({ L, version: "1.0.0", stagedDir: s.dir, expectedChecksum: s.sum, selfTest: () => {} });
    return { repo, L };
  }

  try {
    await check("install: OTLP header + hooks + exclude; manifest fingerprints-only; stable launcher", async () => {
      const { repo, L } = await scene();
      const res = installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      assert.strictEqual(readJson(res.settingsLocalPath).env.OTEL_EXPORTER_OTLP_HEADERS, `x-gman-local-secret=${SECRET}`);
      const cmd = readJson(res.hookSettingsPath).hooks.PreToolUse[0].hooks[0].command;
      assert.strictEqual(cmd, `${stableLauncher(L)} hook PreToolUse`);
      assert.ok(cmd.includes("/bin/current/bin/gman") && !cmd.includes("/versions/"), "hooks use the upgrade-safe current launcher");
      assert.ok(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8").includes(".claude/settings.local.json"));
      const m = readManifest(L.manifestPath)!;
      assert.ok(m.settings!.header_fingerprint.startsWith("sha256:") && !JSON.stringify(m).includes(SECRET));
    });

    await check("uninstall removes gman-owned header/hooks/exclude; preserves a user-modified header", async () => {
      const { repo, L } = await scene();
      const res = installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      const u = uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo });
      assert.ok(u.headerRemoved && u.hooksRemoved > 0 && u.excludeRemoved);
      assert.ok(!readJson(res.settingsLocalPath).env?.OTEL_EXPORTER_OTLP_HEADERS, "header removed");
      // user-modified case
      const s2 = await scene();
      const res2 = installSettings({ L: s2.L, adapter: CLAUDE_CODE_ADAPTER, cwd: s2.repo, secret: SECRET });
      const doc = readJson(res2.settingsLocalPath);
      doc.env.OTEL_EXPORTER_OTLP_HEADERS = "x-gman-local-secret=USER-CHANGED";
      fs.writeFileSync(res2.settingsLocalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
      const u2 = uninstallSettings({ L: s2.L, adapter: CLAUDE_CODE_ADAPTER, cwd: s2.repo });
      assert.ok(u2.headerPreserved && !u2.headerRemoved);
      assert.strictEqual(readJson(res2.settingsLocalPath).env.OTEL_EXPORTER_OTLP_HEADERS, "x-gman-local-secret=USER-CHANGED");
    });

    await check("install preserves unrelated settings + foreign hooks", async () => {
      const { repo, L } = await scene();
      const sharedPath = path.join(repo, ".claude", "settings.json");
      fs.writeFileSync(sharedPath, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "someone-elses-hook" }] }] } }, null, 2) + "\n");
      installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      assert.ok(readJson(sharedPath).hooks.PreToolUse.some((g: any) => g.hooks?.some((h: any) => h.command === "someone-elses-hook")), "foreign hook preserved");
      uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo });
      assert.ok(readJson(sharedPath).hooks.PreToolUse.some((g: any) => g.hooks?.some((h: any) => h.command === "someone-elses-hook")), "foreign hook survives uninstall");
    });

    await check("prerequisites are validated before any mutation (no manifest → nothing written)", async () => {
      const base = path.join(tmp, `nm${n++}`);
      const repo = makeRepo(base);
      const gmanParent = path.join(base, "home");
      fs.mkdirSync(gmanParent, { recursive: true, mode: 0o700 });
      const L = ensureLayout(path.join(gmanParent, ".gman")); // NO managed runtime → no manifest
      assert.throws(() => installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET }), /no manifest/);
      assert.ok(!fs.existsSync(path.join(repo, ".claude", "settings.local.json")), "no secret file created");
      assert.ok(!fs.existsSync(path.join(repo, ".claude", "settings.json")), "no hooks file created");
      assert.ok(!fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8").includes(".claude/settings.local.json"));
    });

    await check("a hostile launcher path is shell-quoted (sh recovers the exact argv)", async () => {
      const { repo, L } = await scene("weird name with $pace"); // GMAN_HOME parent has a space + metachar
      const res = installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      const cmd = readJson(res.hookSettingsPath).hooks.PreToolUse[0].hooks[0].command;
      assert.deepStrictEqual(shArgv(cmd), [stableLauncher(L), "hook", "PreToolUse"], "sh parses the exact argv, no injection/breakage");
    });

    await check("a failed reinstall restores the exact prior header/hooks/exclude/manifest", async () => {
      const { repo, L } = await scene();
      const localPath = path.join(repo, ".claude", "settings.local.json");
      const sharedPath = path.join(repo, ".claude", "settings.json");
      const excludePath = path.join(repo, ".git", "info", "exclude");
      const receiverPath = path.join(L.stateDir, "otlp-secret.json");
      installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: "OLD_SECRET_VALUE_1" });
      const prior = { local: fs.readFileSync(localPath, "utf8"), shared: fs.readFileSync(sharedPath, "utf8"), exclude: fs.readFileSync(excludePath, "utf8"), manifest: fs.readFileSync(L.manifestPath, "utf8"), receiver: fs.readFileSync(receiverPath, "utf8") };
      // a reinstall with a different secret that fails before commit → must restore prior exactly
      assert.throws(() => installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: "NEW_SECRET_VALUE_2", __failBeforeManifest: true }), /rolled back/);
      assert.strictEqual(fs.readFileSync(localPath, "utf8"), prior.local, "local settings (prior header) restored");
      assert.strictEqual(fs.readFileSync(sharedPath, "utf8"), prior.shared, "shared settings restored");
      assert.strictEqual(fs.readFileSync(excludePath, "utf8"), prior.exclude, "info/exclude restored");
      assert.strictEqual(fs.readFileSync(L.manifestPath, "utf8"), prior.manifest, "manifest restored");
      assert.strictEqual(fs.readFileSync(receiverPath, "utf8"), prior.receiver, "receiver secret restored (matches the restored header)");
      assert.ok(!fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "journal cleared");
    });

    // snapshot the current canonical files as .si-<key>.bak; return the backups array.
    const TKEYS = ["local", "shared", "exclude", "manifest", "receiver", "commit", "port"] as const;
    const targetsOf = (L: GmanLayout, repo: string): Record<string, string> => {
      const r = resolveMainCheckoutSettings(repo);
      return { local: r.settingsLocalPath, shared: path.join(r.mainWorktreeRoot, ".claude", "settings.json"), exclude: r.excludePath, manifest: L.manifestPath, receiver: path.join(L.stateDir, "otlp-secret.json"), commit: path.join(L.stateDir, "placement-commit.json"), port: path.join(L.stateDir, "receiver.json") };
    };
    const snapshot = (L: GmanLayout, repo: string) => {
      const t = targetsOf(L, repo);
      return TKEYS.map((key) => {
        const p = t[key];
        if (!fs.existsSync(p)) return { key, present: false, fingerprint: null, mode: null };
        const bytes = fs.readFileSync(p);
        fs.writeFileSync(path.join(L.stateDir, `.si-${key}.bak`), bytes, { mode: 0o600 });
        return { key, present: true, fingerprint: fp(bytes), mode: fs.statSync(p).mode & 0o777 };
      });
    };
    const state = (b: Buffer, mode = 0o600) => ({ fingerprint: fp(b), mode });
    const baseJournal = (extra: any) => ({ kind: "install", created_dir: "none", written: {}, ...extra });
    const writeJournalRaw = (L: GmanLayout, obj: any) => fs.writeFileSync(path.join(L.stateDir, "settings-journal.json"), JSON.stringify(baseJournal(obj)), { mode: 0o600 });

    await check("recovery rolls forward only for an attempt-bound committed manifest", async () => {
      const a = await scene();
      installSettings({ L: a.L, adapter: CLAUDE_CODE_ADAPTER, cwd: a.repo, secret: SECRET });
      const m = readManifest(a.L.manifestPath)!;
      const localPath = path.join(a.repo, ".claude", "settings.local.json");
      const before = fs.readFileSync(localPath, "utf8");
      // journal bound to this attempt → committed → forward
      writeJournalRaw(a.L, { attempt: m.settings!.attempt, phase: "preparing", expected_header_fp: m.settings!.header_fingerprint, expected_hook_fp: m.settings!.hook_command_fingerprint, backups: snapshot(a.L, a.repo) });
      assert.strictEqual(recoverSettingsInstall(a.L, a.repo), "committed");
      assert.strictEqual(fs.readFileSync(localPath, "utf8"), before);
      // a different attempt with the same fingerprints is not this attempt's commit → rolls back
      const b = await scene();
      installSettings({ L: b.L, adapter: CLAUDE_CODE_ADAPTER, cwd: b.repo, secret: SECRET });
      const bm = readManifest(b.L.manifestPath)!;
      writeJournalRaw(b.L, { attempt: "some-other-attempt", phase: "preparing", expected_header_fp: bm.settings!.header_fingerprint, expected_hook_fp: bm.settings!.hook_command_fingerprint, backups: snapshot(b.L, b.repo) });
      assert.strictEqual(recoverSettingsInstall(b.L, b.repo), "rolled_back"); // stale manifest not mistaken for this attempt
    });

    await check("rollback restores an attempt-written file but stops on an unknown concurrent edit", async () => {
      // our-write drift → restore prior
      const a = await scene();
      installSettings({ L: a.L, adapter: CLAUDE_CODE_ADAPTER, cwd: a.repo, secret: "OLD_SECRET_VALUE_1" });
      const t = targetsOf(a.L, a.repo);
      const priorLocal = fs.readFileSync(t.local, "utf8");
      const backups = snapshot(a.L, a.repo);
      const ourWrite = Buffer.from(JSON.stringify({ env: { OTEL_EXPORTER_OTLP_HEADERS: "x-gman-local-secret=OURWRITE" } }) + "\n");
      fs.writeFileSync(t.local, ourWrite, { mode: 0o600 });
      writeJournalRaw(a.L, { attempt: "x", phase: "preparing", expected_header_fp: fp(Buffer.from("n1")), expected_hook_fp: fp(Buffer.from("n2")), backups, written: { local: state(ourWrite) } });
      assert.strictEqual(recoverSettingsInstall(a.L, a.repo), "rolled_back");
      assert.strictEqual(fs.readFileSync(t.local, "utf8"), priorLocal, "attempt-written file restored to prior");

      // unknown drift (a real user edit) → stop, journal retained
      const b = await scene();
      installSettings({ L: b.L, adapter: CLAUDE_CODE_ADAPTER, cwd: b.repo, secret: "OLD_SECRET_VALUE_1" });
      const tb = targetsOf(b.L, b.repo);
      const backupsB = snapshot(b.L, b.repo);
      const userEdit = JSON.stringify({ env: { OTEL_EXPORTER_OTLP_HEADERS: "x-gman-local-secret=USER-EDIT" }, note: "mine" }) + "\n";
      fs.writeFileSync(tb.local, userEdit, { mode: 0o600 });
      writeJournalRaw(b.L, { attempt: "y", phase: "preparing", expected_header_fp: fp(Buffer.from("n1")), expected_hook_fp: fp(Buffer.from("n2")), backups: backupsB }); // NOT recorded/owned as ours
      assert.throws(() => recoverSettingsInstall(b.L, b.repo), /concurrent drift/);
      assert.strictEqual(fs.readFileSync(tb.local, "utf8"), userEdit, "user edit untouched");
      assert.ok(fs.existsSync(path.join(b.L.stateDir, "settings-journal.json")), "journal retained on unknown drift");
    });

    await check("a capturing-phase crash discards partial backups and converges (prior intact)", async () => {
      const { repo, L } = await scene();
      installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET }); // establish a durable prior
      const t = targetsOf(L, repo);
      const priorLocal = fs.readFileSync(t.local, "utf8");
      const priorManifest = fs.readFileSync(L.manifestPath, "utf8");
      // simulate a crash mid-capture: journal says capturing with only a partial backup set,
      // while the manifest (a captured target) is already present on disk.
      fs.writeFileSync(path.join(L.stateDir, ".si-local.bak"), fs.readFileSync(t.local), { mode: 0o600 });
      writeJournalRaw(L, { attempt: "cap", phase: "capturing", expected_header_fp: fp(Buffer.from("n1")), expected_hook_fp: fp(Buffer.from("n2")), backups: [{ key: "local", present: true, fingerprint: fp(fs.readFileSync(t.local)), mode: 0o600 }] });
      assert.strictEqual(recoverSettingsInstall(L, repo), "rolled_back"); // NOT stuck on "unknown drift"
      assert.ok(!fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "journal discarded");
      assert.ok(!fs.existsSync(path.join(L.stateDir, ".si-local.bak")), "partial backup discarded");
      assert.strictEqual(fs.readFileSync(t.local, "utf8"), priorLocal, "prior local untouched");
      assert.strictEqual(fs.readFileSync(L.manifestPath, "utf8"), priorManifest, "prior manifest untouched");
    });

    await check("an effect→journal crash converges via predeclared exact writes (every boundary)", async () => {
      // A failure injected after each effect (before any later journal write) rolls back
      // cleanly because the exact post-effect {fingerprint,mode} was journaled before the
      // effect ran. A fresh scene keeps local un-ignored so the exclude effect runs too.
      const readOrNull = (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
      for (const at of ["exclude", "local", "shared"] as const) {
        const { repo, L } = await scene();
        const t = targetsOf(L, repo);
        const prior = { local: readOrNull(t.local), shared: readOrNull(t.shared), exclude: readOrNull(t.exclude) };
        assert.throws(() => installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET, __failAfterEffect: at }), /rolled back|drift/);
        assert.strictEqual(readOrNull(t.local), prior.local, `local restored after ${at} crash`);
        assert.strictEqual(readOrNull(t.shared), prior.shared, `shared restored after ${at} crash`);
        assert.strictEqual(readOrNull(t.exclude), prior.exclude, `exclude restored after ${at} crash`);
        assert.ok(!fs.existsSync(path.join(L.stateDir, "settings-journal.json")), `journal cleared after ${at} crash`);
      }
    });

    await check("component presence alone never authorizes a whole-file restore", async () => {
      // Reinstall over pre-existing GMAN hooks: the hook plan is a no-op, so 'shared' is
      // Not predeclared. A user then edits shared (unrelated key) and the attempt crashes.
      // The old matching hook must not be read as "our output" — the edit is preserved.
      const { repo, L } = await scene();
      installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET }); // hooks now present
      const m = readManifest(L.manifestPath)!;
      const t = targetsOf(L, repo);
      const backups = snapshot(L, repo);
      const sharedDoc = readJson(t.shared);
      sharedDoc.userKey = "my important edit"; // concurrent unrelated user edit — old GMAN hooks still inside
      const edited = JSON.stringify(sharedDoc, null, 2) + "\n";
      fs.writeFileSync(t.shared, edited);
      writeJournalRaw(L, { attempt: "re", phase: "preparing", expected_header_fp: m.settings!.header_fingerprint, expected_hook_fp: m.settings!.hook_command_fingerprint, backups }); // shared has NO written entry
      assert.throws(() => recoverSettingsInstall(L, repo), /concurrent drift on 'shared'/);
      assert.strictEqual(fs.readFileSync(t.shared, "utf8"), edited, "user edit preserved — matching hook inside did not authorize restore");
      assert.ok(fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "journal retained for manual review");

      // Same for local: the expected header present + an unrelated user key, not predeclared → stop.
      const b = await scene();
      installSettings({ L: b.L, adapter: CLAUDE_CODE_ADAPTER, cwd: b.repo, secret: SECRET });
      const bm = readManifest(b.L.manifestPath)!;
      const tb = targetsOf(b.L, b.repo);
      const backupsB = snapshot(b.L, b.repo);
      const localDoc = readJson(tb.local);
      localDoc.userKey = "mine"; // header still ours, but the file is no longer any state we produced
      const editedLocal = JSON.stringify(localDoc, null, 2) + "\n";
      fs.writeFileSync(tb.local, editedLocal, { mode: 0o600 });
      writeJournalRaw(b.L, { attempt: "re2", phase: "preparing", expected_header_fp: bm.settings!.header_fingerprint, expected_hook_fp: fp(Buffer.from("n2")), backups: backupsB });
      assert.throws(() => recoverSettingsInstall(b.L, b.repo), /concurrent drift on 'local'/);
      assert.strictEqual(fs.readFileSync(tb.local, "utf8"), editedLocal, "header presence did not authorize restoring over the user's file");
    });

    await check("a concurrent edit between plan and apply is CAS-refused for every effect", async () => {
      // The executor writes only the predeclared bytes, CAS-bound to the snapshot the plan
      // consumed. An edit landing between snapshot and apply makes the apply refuse — the
      // effect can never write bytes that differ from j.written, and the edit is preserved.
      const edits: Record<string, (p: string) => void> = {
        exclude: (p) => fs.appendFileSync(p, "user-added-line\n"),
        local: (p) => fs.writeFileSync(p, JSON.stringify({ mine: true }) + "\n", { mode: 0o600 }),
        shared: (p) => fs.writeFileSync(p, JSON.stringify({ userKey: "mine" }) + "\n"),
      };
      for (const at of ["exclude", "local", "shared"] as const) {
        const { repo, L } = await scene();
        const t = targetsOf(L, repo);
        const priorBytes = fs.existsSync(t[at]) ? fs.readFileSync(t[at]) : null;
        const priorMode = priorBytes ? fs.statSync(t[at]).mode & 0o777 : null;
        let fired = false;
        assert.throws(
          () =>
            installSettings({
              L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET,
              __beforeApply: (key) => {
                if (key === at && !fired) {
                  fired = true;
                  edits[at](t[at]);
                }
              },
            }),
          /between plan and apply|concurrent drift/,
          `apply CAS-refused for ${at}`
        );
        assert.ok(fired, `seam fired for ${at}`);
        // the concurrent edit survives; the transaction never overwrote it
        const cur = fs.readFileSync(t[at], "utf8");
        assert.ok(
          at === "exclude" ? cur.endsWith("user-added-line\n") : cur.includes(at === "local" ? "mine" : "userKey"),
          `concurrent ${at} edit preserved`
        );
        assert.ok(fs.existsSync(path.join(L.stateDir, "settings-journal.json")), `journal retained for ${at}`);
        // once the user resolves the edit (restores the snapshot state), recovery converges
        if (priorBytes) fs.writeFileSync(t[at], priorBytes, { mode: priorMode! });
        else fs.unlinkSync(t[at]);
        assert.strictEqual(recoverSettingsInstall(L, repo), "rolled_back", `recovery converges after resolving ${at}`);
        assert.ok(!fs.existsSync(path.join(L.stateDir, "settings-journal.json")), `journal cleared after ${at} convergence`);
      }
    });

    await check("an unsafe-mode local/receiver secret file is refused before its bytes are consumed", async () => {
      // local at 0644 → refused at snapshot: no backup copy, no mutation anywhere
      const a = await scene();
      const ta = targetsOf(a.L, a.repo);
      const localContent = JSON.stringify({ env: { OTEL_EXPORTER_OTLP_HEADERS: "x-gman-local-secret=OLD" } }) + "\n";
      fs.writeFileSync(ta.local, localContent, { mode: 0o644 }); // world-readable secret file
      assert.throws(() => installSettings({ L: a.L, adapter: CLAUDE_CODE_ADAPTER, cwd: a.repo, secret: SECRET }), /unsafe mode|refusing to read 'local'/);
      assert.ok(!fs.existsSync(path.join(a.L.stateDir, ".si-local.bak")), "unsafe local was never copied to a backup");
      assert.strictEqual(fs.readFileSync(ta.local, "utf8"), localContent, "unsafe local untouched");
      assert.strictEqual(fs.statSync(ta.local).mode & 0o777, 0o644, "unsafe local mode untouched");
      assert.ok(!fs.existsSync(ta.receiver), "no receiver written");
      // the unsafe local is now refused in preflight (before any journal exists) → idle
      assert.strictEqual(recoverSettingsInstall(a.L, a.repo), "idle", "refused before transaction authority — nothing to recover");

      // receiver at 0644 → refused at snapshot before its bytes are read or overwritten
      const b = await scene();
      installSettings({ L: b.L, adapter: CLAUDE_CODE_ADAPTER, cwd: b.repo, secret: SECRET });
      const tb = targetsOf(b.L, b.repo);
      const receiverContent = fs.readFileSync(tb.receiver, "utf8");
      fs.chmodSync(tb.receiver, 0o644);
      assert.throws(() => installSettings({ L: b.L, adapter: CLAUDE_CODE_ADAPTER, cwd: b.repo, secret: "NEW_SECRET_VALUE_2" }), /unsafe mode|refusing to read 'receiver'/);
      assert.ok(!fs.existsSync(path.join(b.L.stateDir, ".si-receiver.bak")), "unsafe receiver was never copied to a backup");
      assert.strictEqual(fs.readFileSync(tb.receiver, "utf8"), receiverContent, "unsafe receiver not overwritten");
      assert.strictEqual(fs.statSync(tb.receiver).mode & 0o777, 0o644, "unsafe receiver mode untouched");
      assert.strictEqual(recoverSettingsInstall(b.L, b.repo), "rolled_back", "capturing journal discards cleanly");
    });

    await check("a chmod-only change between plan and apply is CAS-refused (receiver + shared)", async () => {
      // receiver: snapshot at 0600, chmodded to 0644 before its apply → refused; rollback repairs the mode
      const a = await scene();
      installSettings({ L: a.L, adapter: CLAUDE_CODE_ADAPTER, cwd: a.repo, secret: SECRET });
      const ta = targetsOf(a.L, a.repo);
      assert.throws(
        () => installSettings({ L: a.L, adapter: CLAUDE_CODE_ADAPTER, cwd: a.repo, secret: "NEW_SECRET_VALUE_2", __beforeApply: (key) => key === "receiver" && fs.chmodSync(ta.receiver, 0o644) }),
        /between plan and apply/
      );
      assert.strictEqual(fs.statSync(ta.receiver).mode & 0o777, 0o600, "rollback restored the receiver's prior 0600 mode");
      assert.ok(!fs.existsSync(path.join(a.L.stateDir, "settings-journal.json")), "converged (mode-only drift is restorable)");

      // shared: pre-existing foreign hooks at 0644, chmodded to 0600 before the hook apply → refused; prior mode restored
      const b = await scene();
      const tb = targetsOf(b.L, b.repo);
      const foreign = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "foreign" }] }] } }, null, 2) + "\n";
      fs.writeFileSync(tb.shared, foreign, { mode: 0o644 });
      assert.throws(
        () => installSettings({ L: b.L, adapter: CLAUDE_CODE_ADAPTER, cwd: b.repo, secret: SECRET, __beforeApply: (key) => key === "shared" && fs.chmodSync(tb.shared, 0o600) }),
        /between plan and apply/
      );
      assert.strictEqual(fs.readFileSync(tb.shared, "utf8"), foreign, "shared content is the prior foreign-only doc");
      assert.strictEqual(fs.statSync(tb.shared).mode & 0o777, 0o644, "rollback restored the shared file's prior mode");
      assert.ok(!fs.existsSync(tb.local), "local rolled back to absent");
      assert.ok(!fs.existsSync(path.join(b.L.stateDir, "settings-journal.json")), "converged");
    });

    await check("a chmod-only drift on a secret file is restored (mode compared, not just bytes)", async () => {
      const { repo, L } = await scene();
      installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      const m = readManifest(L.manifestPath)!;
      const t = targetsOf(L, repo);
      const backups = snapshot(L, repo); // captures local at 0600
      fs.chmodSync(t.local, 0o644); // bytes unchanged, mode now world-readable — a leaked secret
      writeJournalRaw(L, { attempt: "z", phase: "finalizing", outcome: "rolled_back", expected_header_fp: m.settings!.header_fingerprint, expected_hook_fp: m.settings!.hook_command_fingerprint, backups, owned: ["local"] });
      assert.strictEqual(recoverSettingsInstall(L, repo), "rolled_back");
      assert.strictEqual(fs.statSync(t.local).mode & 0o777, 0o600, "secret file mode restored to 0600 (not treated as prior-equal)");
    });

    await check("a crafted/malformed journal and a crafted manifest exclude_path mutate nothing", async () => {
      const { repo, L } = await scene();
      installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      // malformed journal → install/recover refuse, nothing changes
      fs.writeFileSync(path.join(L.stateDir, "settings-journal.json"), "{ not json", { mode: 0o600 });
      assert.throws(() => recoverSettingsInstall(L, repo), /not valid JSON|malformed/);
      assert.throws(() => installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET }), /not valid JSON|malformed/);
      fs.unlinkSync(path.join(L.stateDir, "settings-journal.json"));
      // crafted manifest exclude_path (points elsewhere) → uninstall refuses
      const m = readManifest(L.manifestPath)!;
      const evil = path.join(repo, "evil-exclude");
      fs.writeFileSync(evil, ".claude/settings.local.json\n");
      writeManifest(L.manifestPath, { ...m, exclude: { exclude_path: evil, content_fingerprint: m.exclude!.content_fingerprint } });
      assert.throws(() => uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo }), /exclude path does not match/);
      assert.strictEqual(fs.readFileSync(evil, "utf8"), ".claude/settings.local.json\n", "crafted exclude target untouched");
    });

    await check("uninstall refuses a symlinked settings file with nothing mutated (failure-atomic)", async () => {
      const { repo, L } = await scene();
      const res = installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      const sharedBefore = fs.readFileSync(path.join(repo, ".claude", "settings.json"), "utf8");
      const excludeBefore = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
      // replace the local settings with a symlink to an external file
      const ext = path.join(tmp, `ext-${n}.json`);
      fs.writeFileSync(ext, JSON.stringify({ env: { OTEL_EXPORTER_OTLP_HEADERS: "x-gman-local-secret=ELSEWHERE" } }));
      fs.unlinkSync(res.settingsLocalPath);
      fs.symlinkSync(ext, res.settingsLocalPath);
      // the snapshot refuses the symlink before any target is mutated — no partial uninstall
      assert.throws(() => uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo }), /symlink|unsafe/);
      assert.strictEqual(readJson(ext).env.OTEL_EXPORTER_OTLP_HEADERS, "x-gman-local-secret=ELSEWHERE", "external target untouched");
      assert.strictEqual(fs.readFileSync(path.join(repo, ".claude", "settings.json"), "utf8"), sharedBefore, "hooks untouched (no partial removal)");
      assert.strictEqual(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8"), excludeBefore, "exclude untouched");
      assert.ok(fs.existsSync(path.join(L.stateDir, "otlp-secret.json")), "receiver state untouched");
    });

    await check("uninstall is failure-atomic — a crash after partial removal rolls back completely", async () => {
      for (const at of ["local", "shared", "exclude", "receiver"] as const) {
        const { repo, L } = await scene();
        installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
        const t = targetsOf(L, repo);
        const prior = Object.fromEntries(TKEYS.map((k) => [k, fs.existsSync(t[k]) ? fs.readFileSync(t[k], "utf8") : null]));
        assert.throws(() => uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, __failAfterEffect: at }), /rolled back/);
        for (const k of TKEYS) {
          const cur = fs.existsSync(t[k]) ? fs.readFileSync(t[k], "utf8") : null;
          assert.strictEqual(cur, prior[k], `'${k}' restored after ${at} crash`);
        }
        assert.ok(!fs.existsSync(path.join(L.stateDir, "settings-journal.json")), `journal cleared after ${at} crash`);
        // the enrollment still works: a clean uninstall completes afterwards
        const u = uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo });
        assert.ok(u.headerRemoved, "clean uninstall succeeds after the rolled-back attempt");
      }
    });

    await check("uninstall preflights a crafted exclude_path before removing anything", async () => {
      const { repo, L } = await scene();
      installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      const t = targetsOf(L, repo);
      const localBefore = fs.readFileSync(t.local, "utf8");
      const m = readManifest(L.manifestPath)!;
      const evil = path.join(repo, "evil-exclude");
      fs.writeFileSync(evil, ".claude/settings.local.json\n");
      writeManifest(L.manifestPath, { ...m, exclude: { exclude_path: evil, content_fingerprint: m.exclude!.content_fingerprint } });
      assert.throws(() => uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo }), /exclude path does not match/);
      assert.strictEqual(fs.readFileSync(t.local, "utf8"), localBefore, "header NOT removed before the mismatch was detected");
      assert.ok(fs.existsSync(path.join(L.stateDir, "otlp-secret.json")), "receiver untouched");
    });

    await check("reopen after partial uninstall never commits — the manifest relinquish is the commit point", async () => {
      // Boundary A (process loss after only the header outcome was journaled + applied):
      // recovery must roll back, never declare the partial uninstall committed.
      const a = await scene();
      installSettings({ L: a.L, adapter: CLAUDE_CODE_ADAPTER, cwd: a.repo, secret: SECRET });
      const ta = targetsOf(a.L, a.repo);
      const ma = readManifest(a.L.manifestPath)!;
      const priorLocalA = fs.readFileSync(ta.local, "utf8");
      const backupsA = snapshot(a.L, a.repo);
      const plannedA = Buffer.from(planRemoveOtlpHeader(priorLocalA, ma.settings!.header_fingerprint).content!);
      fs.writeFileSync(ta.local, plannedA, { mode: 0o600 }); // the header-removal apply ran, then the process died
      writeJournalRaw(a.L, { attempt: "u1", kind: "uninstall", phase: "preparing", expected_header_fp: ma.settings!.header_fingerprint, expected_hook_fp: ma.settings!.hook_command_fingerprint, backups: backupsA, written: { local: state(plannedA) } });
      assert.strictEqual(recoverSettingsInstall(a.L, a.repo), "rolled_back", "a partial uninstall is NOT committed");
      assert.strictEqual(fs.readFileSync(ta.local, "utf8"), priorLocalA, "header restored");
      assert.ok(readManifest(a.L.manifestPath)!.settings, "enrollment intact");
      assert.ok(fs.existsSync(ta.receiver), "receiver intact");

      // Boundary B (everything applied except the final manifest relinquish): still rolled back.
      const b = await scene();
      installSettings({ L: b.L, adapter: CLAUDE_CODE_ADAPTER, cwd: b.repo, secret: SECRET });
      const tb = targetsOf(b.L, b.repo);
      const mb = readManifest(b.L.manifestPath)!;
      const priorLocalB = fs.readFileSync(tb.local, "utf8");
      const priorReceiverB = fs.readFileSync(tb.receiver, "utf8");
      const backupsB = snapshot(b.L, b.repo);
      const plannedB = Buffer.from(planRemoveOtlpHeader(priorLocalB, mb.settings!.header_fingerprint).content!);
      const { settings: _s1, exclude: _e1, ...restB } = mb;
      const manifestB = Buffer.from(JSON.stringify(restB, null, 2) + "\n");
      fs.writeFileSync(tb.local, plannedB, { mode: 0o600 });
      fs.unlinkSync(tb.receiver);
      fs.unlinkSync(tb.commit);
      writeJournalRaw(b.L, { attempt: "u2", kind: "uninstall", phase: "preparing", expected_header_fp: mb.settings!.header_fingerprint, expected_hook_fp: mb.settings!.hook_command_fingerprint, backups: backupsB, written: { local: state(plannedB), receiver: null, commit: null, manifest: state(manifestB) } });
      assert.strictEqual(recoverSettingsInstall(b.L, b.repo), "rolled_back", "manifest outcome missing on disk → rolled back");
      assert.strictEqual(fs.readFileSync(tb.local, "utf8"), priorLocalB, "header restored");
      assert.strictEqual(fs.readFileSync(tb.receiver, "utf8"), priorReceiverB, "receiver restored");
      assert.ok(readManifest(b.L.manifestPath)!.settings, "enrollment intact");

      // Boundary C (manifest relinquish applied too — the true commit point): rolls forward.
      const c = await scene();
      installSettings({ L: c.L, adapter: CLAUDE_CODE_ADAPTER, cwd: c.repo, secret: SECRET });
      const tc = targetsOf(c.L, c.repo);
      const mc = readManifest(c.L.manifestPath)!;
      const priorLocalC = fs.readFileSync(tc.local, "utf8");
      const backupsC = snapshot(c.L, c.repo);
      const plannedC = Buffer.from(planRemoveOtlpHeader(priorLocalC, mc.settings!.header_fingerprint).content!);
      const { settings: _s2, exclude: _e2, ...restC } = mc;
      const manifestC = Buffer.from(JSON.stringify(restC, null, 2) + "\n");
      fs.writeFileSync(tc.local, plannedC, { mode: 0o600 });
      fs.unlinkSync(tc.receiver);
      fs.unlinkSync(tc.commit);
      fs.writeFileSync(tc.manifest, manifestC, { mode: 0o600 });
      writeJournalRaw(c.L, { attempt: "u3", kind: "uninstall", phase: "preparing", expected_header_fp: mc.settings!.header_fingerprint, expected_hook_fp: mc.settings!.hook_command_fingerprint, backups: backupsC, written: { local: state(plannedC), receiver: null, commit: null, manifest: state(manifestC) } });
      assert.strictEqual(recoverSettingsInstall(c.L, c.repo), "committed", "complete outcome set incl. manifest → forward");
      assert.strictEqual(fs.readFileSync(tc.local, "utf8"), plannedC.toString("utf8"), "header removal kept");
      assert.ok(!readManifest(c.L.manifestPath)!.settings, "manifest relinquished");
      assert.ok(!fs.existsSync(path.join(c.L.stateDir, "settings-journal.json")), "journal cleared");
    });

    await check("directory intent never authorizes removal; only proven creation does", async () => {
      // capturing + pending: an empty .claude present after the crash is not ours — kept.
      const a = await scene(); // makeRepo pre-creates an empty .claude
      writeJournalRaw(a.L, { attempt: "d1", kind: "install", created_dir: "pending", phase: "capturing", expected_header_fp: fp(Buffer.from("n1")), expected_hook_fp: fp(Buffer.from("n2")), backups: [] });
      assert.strictEqual(recoverSettingsInstall(a.L, a.repo), "rolled_back");
      assert.ok(fs.existsSync(path.join(a.repo, ".claude")), "capturing recovery never removes the directory");

      // preparing + pending (intent recorded, mkdir unproven): kept.
      const b = await scene();
      writeJournalRaw(b.L, { attempt: "d2", kind: "install", created_dir: "pending", phase: "preparing", expected_header_fp: fp(Buffer.from("n1")), expected_hook_fp: fp(Buffer.from("n2")), backups: snapshot(b.L, b.repo) });
      assert.strictEqual(recoverSettingsInstall(b.L, b.repo), "rolled_back");
      assert.ok(fs.existsSync(path.join(b.repo, ".claude")), "unproven intent does not authorize removal");

      // preparing + "created" without the attempt-bound marker (crafted/stale claim,
      // or a lost mkdir race): the journal assertion alone is not ownership — kept.
      const c = await scene();
      writeJournalRaw(c.L, { attempt: "d3", kind: "install", created_dir: "created", phase: "preparing", expected_header_fp: fp(Buffer.from("n1")), expected_hook_fp: fp(Buffer.from("n2")), backups: snapshot(c.L, c.repo) });
      assert.strictEqual(recoverSettingsInstall(c.L, c.repo), "rolled_back");
      assert.ok(fs.existsSync(path.join(c.repo, ".claude")), "a 'created' claim without the O_EXCL marker never removes the dir");

      // preparing + "created" with the attempt-bound marker as sole content: removed.
      const d = await scene();
      fs.writeFileSync(path.join(d.repo, ".claude", ".gman-txn-d4"), "", { mode: 0o600 });
      writeJournalRaw(d.L, { attempt: "d4", kind: "install", created_dir: "created", phase: "preparing", expected_header_fp: fp(Buffer.from("n1")), expected_hook_fp: fp(Buffer.from("n2")), backups: snapshot(d.L, d.repo) });
      assert.strictEqual(recoverSettingsInstall(d.L, d.repo), "rolled_back");
      assert.ok(!fs.existsSync(path.join(d.repo, ".claude")), "marker-proven ownership with only the marker inside → removed");
    });

    await check("a corrupt existing journal is recovery-required, never compensation-safe preflight", async () => {
      const { repo, L } = await scene();
      fs.writeFileSync(path.join(L.stateDir, "settings-journal.json"), "{ not json", { mode: 0o600 });
      for (const attempt of [
        () => installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET }),
        () => uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo }),
      ]) {
        let e: any;
        try {
          attempt();
          assert.fail("should have thrown");
        } catch (err) {
          e = err;
        }
        assert.strictEqual(e.name, "SettingsRecoveryRequiredError", "corrupt journal → recovery-required, NOT preflight");
        assert.ok(fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "the corrupt journal is retained for review");
      }
    });

    await check("an unremovable marker keeps the journal (fail-closed), then converges once removable", async () => {
      const { repo, L } = await scene();
      const claudeDir = path.join(repo, ".claude");
      fs.writeFileSync(path.join(claudeDir, ".gman-txn-m1"), "", { mode: 0o600 });
      writeJournalRaw(L, { attempt: "m1", kind: "install", created_dir: "created", phase: "preparing", expected_header_fp: fp(Buffer.from("n1")), expected_hook_fp: fp(Buffer.from("n2")), backups: snapshot(L, repo) });
      fs.chmodSync(claudeDir, 0o500); // marker unlink will fail: directory not writable
      try {
        assert.throws(() => recoverSettingsInstall(L, repo), /marker could not be verifiably removed/);
        assert.ok(fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "journal RETAINED while the marker survives");
      } finally {
        fs.chmodSync(claudeDir, 0o700);
      }
      // once removable, recovery converges: marker gone, dir removed, journal cleared
      assert.strictEqual(recoverSettingsInstall(L, repo), "rolled_back");
      assert.ok(!fs.existsSync(claudeDir), "marker-proven dir removed after convergence");
      assert.ok(!fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "journal cleared only after the marker was proven gone");
    });

    await check("a terminal-fsync failure is typed durability-unknown, never a clean rollback", async () => {
      const { repo, L } = await scene();
      let e: any;
      try {
        installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET, __failTerminalFsync: true });
        assert.fail("should have thrown");
      } catch (err) {
        e = err;
      }
      assert.strictEqual(e.name, "SettingsRecoveryRequiredError", "typed recovery-required, not rolled-back");
      assert.match(e.message, /COMMITTED but terminal cleanup/);
      // this is exactly the 'absence is not proof' state: committed, yet no artifacts remain
      assert.ok(readManifest(L.manifestPath)!.settings, "the install IS committed");
      assert.ok(!fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "no journal remains");
    });

    await check("an install-created .claude dir is removed again on rollback (empty) and kept when reused", async () => {
      // fresh repo with no .claude dir: a failed install removes the dir it created
      const base = path.join(tmp, `cd${n++}`);
      const repo = makeRepo(base);
      fs.rmdirSync(path.join(repo, ".claude")); // makeRepo pre-creates it; drop for this scene
      const gmanParent = path.join(base, "home");
      fs.mkdirSync(gmanParent, { recursive: true, mode: 0o700 });
      const L = ensureLayout(path.join(gmanParent, ".gman"));
      const s = stage(L, "v1");
      await installManagedRuntime({ L, version: "1.0.0", stagedDir: s.dir, expectedChecksum: s.sum, selfTest: () => {} });
      assert.throws(() => installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET, __failBeforeManifest: true }), /rolled back/);
      assert.ok(!fs.existsSync(path.join(repo, ".claude")), "created .claude removed on rollback");
      // a successful install keeps it; uninstall (which never created it) leaves it in place
      installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET });
      assert.ok(fs.existsSync(path.join(repo, ".claude")));
      uninstallSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo });
      assert.ok(fs.existsSync(path.join(repo, ".claude")), "uninstall does not remove the directory");
    });

    console.log(`\nsettings-install: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
