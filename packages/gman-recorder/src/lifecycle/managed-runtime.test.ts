// Managed-runtime install/uninstall proofs:
// durable install transaction + recovery, version-change refusal, mandatory
// self-test, ownership-metadata preservation, evidence preservation/purge, and a
// two-holder proof that the writer lock survives bin removal during uninstall.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { computeDirChecksum, currentTarget, __setFsyncDirForTest } from "./promote.ts";
import { readManifest, writeManifest, type Manifest } from "../runtime/manifest.ts";
import { withWriterLock, LockHeldError } from "../runtime/lock.ts";
import { installManagedRuntime, uninstallManagedRuntime, recoverInstall, compareVersions, InstallVersionConflictError, InstallRecoveryRequiredError } from "./managed-runtime.ts";

const fp = (s: string): string => "sha256:" + createHash("sha256").update(s, "utf8").digest("hex");
const runtimeBakOf = (L: GmanLayout) => path.join(L.stateDir, ".install-runtime.bak");
const manifestBakOf = (L: GmanLayout) => path.join(L.stateDir, ".install-manifest.bak");

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const noop = () => {};
let seq = 0;
function stage(L: GmanLayout, tag: string): { dir: string; sum: string } {
  const dir = path.join(L.stagingDir, `stage.${seq++}`);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "gman"), `#!/usr/bin/env node\nconsole.log('${tag}')\n`, { mode: 0o755 });
  fs.chmodSync(path.join(dir, "bin", "gman"), 0o755);
  fs.writeFileSync(path.join(dir, "package.json"), `{"name":"@gman-ai/recorder","tag":"${tag}"}\n`);
  return { dir, sum: computeDirChecksum(dir) };
}
const installV = (L: GmanLayout, version: string, tag = version, extra: any = {}) => {
  const s = stage(L, tag);
  return installManagedRuntime({ L, version, stagedDir: s.dir, expectedChecksum: s.sum, selfTest: noop, ...extra });
};
function seedEvidence(L: GmanLayout) {
  fs.writeFileSync(path.join(L.journalDir, "records.jsonl"), "{}\n", { mode: 0o600 });
  fs.writeFileSync(path.join(L.outboxDir, "pending.json"), "{}\n", { mode: 0o600 });
  fs.writeFileSync(path.join(L.rawDir, "capture.bin"), "x", { mode: 0o600 });
}
const evidencePresent = (L: GmanLayout) => fs.existsSync(path.join(L.journalDir, "records.jsonl")) && fs.existsSync(path.join(L.outboxDir, "pending.json")) && fs.existsSync(path.join(L.rawDir, "capture.bin"));

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-mrt-"));
  let n = 0;
  const freshEnv = (): GmanLayout => {
    const parent = path.join(tmp, `e${n++}`);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    return ensureLayout(path.join(parent, ".gman"));
  };
  try {
    await check("install composes promote + interpreter + manifest under the lock (mandatory self-test)", async () => {
      const L = freshEnv();
      const r = await installV(L, "1.0.0");
      assert.strictEqual(r.reused, false);
      assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"));
      assert.ok(fs.existsSync(L.runtimePath), "interpreter recorded");
      assert.deepStrictEqual(readManifest(L.manifestPath)!.owned, ["bin", "state"]);
      assert.ok(!fs.existsSync(L.installJournalPath), "install transaction cleared");
      // self-test is mandatory
      const s = stage(L, "x");
      await assert.rejects(installManagedRuntime({ L, version: "1.0.0", stagedDir: s.dir, expectedChecksum: s.sum, selfTest: undefined as any }), /self-test is mandatory/);
    });

    await check("same-version reinstall is idempotent; a differing version is refused (upgrade path)", async () => {
      const L = freshEnv();
      await installV(L, "1.0.0");
      const again = await installV(L, "1.0.0"); // same version + digest
      assert.strictEqual(again.reused, true);
      await assert.rejects(installV(L, "2.0.0"), InstallVersionConflictError); // version change → upgrade path
      assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"), "current unchanged by the refusal");
    });

    await check("allowUpgrade replaces an older version, keeps evidence and metadata, and never goes back", async () => {
      const L = freshEnv();
      await installV(L, "1.9.0");
      seedEvidence(L);
      const m0 = readManifest(L.manifestPath)!;
      writeManifest(L.manifestPath, { ...m0, owned: [...m0.owned, "credentials"] as Manifest["owned"] });
      const r = await installV(L, "1.10.0", "1.10.0", { allowUpgrade: true });
      assert.deepStrictEqual([r.upgradedFrom, r.reused], ["1.9.0", false]);
      assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.10.0"));
      assert.strictEqual(readManifest(L.manifestPath)!.recorder_version, "1.10.0");
      assert.ok(readManifest(L.manifestPath)!.owned.includes("credentials"));
      assert.ok(evidencePresent(L));
      assert.ok(!fs.existsSync(L.installJournalPath));
      assert.strictEqual((await installV(L, "1.10.0", "1.10.0", { allowUpgrade: true })).upgradedFrom, null, "again: nothing to update");
      await assert.rejects(installV(L, "1.9.0", "1.9.0", { allowUpgrade: true }), /a newer recorder \(1\.10\.0\) is already installed/);
      assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.10.0"), "the refusal changed nothing");
    });

    await check("an interrupted upgrade lands on one whole version: the old one before the switch, the new one after", async () => {
      const crash = async (extra: any, arm = () => {}, disarm = () => {}) => {
        const L = freshEnv();
        await installV(L, "1.0.0");
        seedEvidence(L);
        const before = [L.runtimePath, L.manifestPath].map((p) => fs.readFileSync(p, "utf8"));
        arm();
        try {
          await assert.rejects(installV(L, "1.1.0", "1.1.0", { allowUpgrade: true, ...extra }));
        } finally {
          disarm();
        }
        assert.ok(currentTarget(L), "the hooks always have a recorder to run");
        const outcome = await recoverInstall(L);
        assert.ok(evidencePresent(L));
        assert.ok(!fs.existsSync(L.installJournalPath));
        return { L, before, outcome, version: path.basename(currentTarget(L)!) };
      };
      const early = await crash({ selfTest: () => { throw new Error("bad build"); } });
      assert.deepStrictEqual([early.outcome, early.version], ["rolled_back", "1.0.0"]);
      assert.deepStrictEqual([early.L.runtimePath, early.L.manifestPath].map((p) => fs.readFileSync(p, "utf8")), early.before, "prior runtime and manifest restored exactly");
      const switched = await crash({}, () => __setFsyncDirForTest((_d, op) => { if (op === "swapCurrent:bin") throw new Error("crash"); }), () => __setFsyncDirForTest(null));
      assert.deepStrictEqual([switched.outcome, switched.version], ["completed", "1.1.0"]);
      const late = await crash({ __afterCommitBeforeManifest: () => { throw new Error("crash"); } });
      assert.deepStrictEqual([late.outcome, late.version, readManifest(late.L.manifestPath)!.recorder_version], ["completed", "1.1.0", "1.1.0"]);
      // and a retry after the early failure succeeds
      assert.strictEqual((await installV(early.L, "1.1.0", "1.1.0", { allowUpgrade: true })).upgradedFrom, "1.0.0");
    });

    await check("versions compare numerically", async () => {
      const sign = (a: string, b: string) => Math.sign(compareVersions(a, b));
      assert.deepStrictEqual([sign("0.2.0", "0.2.1"), sign("0.10.0", "0.9.9"), sign("1.0.0", "1.0.0"), sign("0.2.1-rc.1", "0.2.1"), sign("0.0.0-stage", "0.1.0")], [-1, 1, 0, -1, -1]);
    });

    await check("reinstall preserves existing ownership metadata (settings/exclude/owned)", async () => {
      const L = freshEnv();
      await installV(L, "1.0.0");
      // simulate ownership metadata the settings sub-slice will add
      const m0 = readManifest(L.manifestPath)!;
      writeManifest(L.manifestPath, {
        ...m0,
        owned: [...m0.owned, "credentials"] as Manifest["owned"],
        settings: { settings_path: "/repo/.claude/settings.local.json", header_fingerprint: "sha256:" + "a".repeat(64), hook_command_fingerprint: "sha256:" + "b".repeat(64) },
      });
      await installV(L, "1.0.0"); // reinstall same version
      const after = readManifest(L.manifestPath)!;
      assert.ok(after.owned.includes("credentials"), "existing owned id preserved");
      assert.ok(after.settings && after.settings.settings_path === "/repo/.claude/settings.local.json", "settings fingerprints preserved");
    });

    await check("install recovery completes the manifest after a crash between commit and manifest", async () => {
      const L = freshEnv();
      await assert.rejects(installV(L, "1.0.0", "1.0.0", { __afterCommitBeforeManifest: () => { throw new Error("crash after commit"); } }));
      assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"), "current committed");
      assert.strictEqual(readManifest(L.manifestPath), null, "manifest not yet written");
      assert.ok(fs.existsSync(L.installJournalPath), "install journal retained");
      assert.strictEqual(await recoverInstall(L), "completed");
      assert.ok(readManifest(L.manifestPath), "manifest completed on recovery");
      assert.ok(!fs.existsSync(L.installJournalPath), "journal cleared");
    });

    const DIGEST0 = "sha256:" + "0".repeat(64);
    await check("install recovery rolls back a partial version + attempt-written runtime (prior absent)", async () => {
      const L = freshEnv();
      fs.mkdirSync(path.join(L.versionsDir, "1.0.0", "bin"), { recursive: true }); // partial promote, no current
      fs.writeFileSync(L.runtimePath, JSON.stringify({ node_path: "/x", node_version: "v22", node_major: 22 }), { mode: 0o600 }); // attempt-written
      const j = { attempt: "a1", version: "1.0.0", expected_digest: DIGEST0, prior_current_version: null, prior_current_digest: null, prior_runtime_present: false, prior_runtime_digest: null, prior_manifest_present: false, prior_manifest_digest: null, phase: "preparing" };
      fs.writeFileSync(L.installJournalPath, JSON.stringify(j), { mode: 0o600 });
      assert.strictEqual(await recoverInstall(L), "rolled_back");
      assert.ok(!fs.existsSync(path.join(L.versionsDir, "1.0.0")), "partial version removed");
      assert.ok(!fs.existsSync(L.runtimePath), "attempt-written runtime removed (prior was absent)");
      assert.ok(!fs.existsSync(L.installJournalPath), "journal cleared");
      assert.strictEqual(await recoverInstall(L), "idle");
      // a stale journal blocks a fresh install until recovered
      fs.writeFileSync(L.installJournalPath, JSON.stringify(j), { mode: 0o600 });
      await assert.rejects(installV(L, "1.0.0"), InstallRecoveryRequiredError);
    });

    await check("a crafted journal cannot traverse out of versions/ to delete evidence", async () => {
      const L = freshEnv();
      seedEvidence(L);
      const evil = { attempt: "a", version: "../../journal", expected_digest: DIGEST0, prior_current_version: null, prior_current_digest: null, prior_runtime_present: false, prior_runtime_digest: null, prior_manifest_present: false, prior_manifest_digest: null, phase: "preparing" };
      fs.writeFileSync(L.installJournalPath, JSON.stringify(evil), { mode: 0o600 });
      await assert.rejects(recoverInstall(L), /unsafe/); // rejected on read, before any deletion
      assert.ok(fs.existsSync(path.join(L.journalDir, "records.jsonl")), "captured evidence not deleted");
      fs.unlinkSync(L.installJournalPath);
    });

    await check("the mandatory self-test runs on verified reuse, not just fresh promotion", async () => {
      const L = freshEnv();
      await installV(L, "1.0.0");
      const b = stage(L, "1.0.0"); // identical content → same digest → reuse path
      let called = 0;
      await assert.rejects(
        installManagedRuntime({ L, version: "1.0.0", stagedDir: b.dir, expectedChecksum: b.sum, selfTest: () => { called++; throw new Error("reuse self-test failed"); } }),
        /self-test failed/
      );
      assert.strictEqual(called, 1, "self-test invoked on reuse");
    });

    await check("a preparing crash where active==prior rolls back (restores prior runtime), not completes", async () => {
      const L = freshEnv();
      const a = stage(L, "1.0.0");
      await installManagedRuntime({ L, version: "1.0.0", stagedDir: a.dir, expectedChecksum: a.sum, selfTest: noop });
      const priorRuntime = fs.readFileSync(L.runtimePath, "utf8");
      const priorManifest = fs.readFileSync(L.manifestPath, "utf8");
      fs.writeFileSync(runtimeBakOf(L), priorRuntime, { mode: 0o600 });
      fs.writeFileSync(manifestBakOf(L), priorManifest, { mode: 0o600 });
      fs.writeFileSync(L.runtimePath, JSON.stringify({ node_path: "/attempt", node_version: "v22", node_major: 22 }), { mode: 0o600 }); // attempt-overwritten
      const j = { attempt: "a", version: "1.0.0", expected_digest: a.sum, prior_current_version: "1.0.0", prior_current_digest: a.sum, prior_runtime_present: true, prior_runtime_digest: fp(priorRuntime), prior_manifest_present: true, prior_manifest_digest: fp(priorManifest), phase: "preparing" };
      fs.writeFileSync(L.installJournalPath, JSON.stringify(j), { mode: 0o600 });
      assert.strictEqual(await recoverInstall(L), "rolled_back");
      assert.strictEqual(fs.readFileSync(L.runtimePath, "utf8"), priorRuntime, "prior runtime restored; attempt bytes discarded");
    });

    await check("rollback restores the prior pointer when current drifted to an unrelated version", async () => {
      const L = freshEnv();
      const a = stage(L, "1.0.0");
      await installManagedRuntime({ L, version: "1.0.0", stagedDir: a.dir, expectedChecksum: a.sum, selfTest: noop });
      // drift `current` to an unrelated, valid versions/2.0.0
      const v2 = path.join(L.versionsDir, "2.0.0");
      fs.mkdirSync(path.join(v2, "bin"), { recursive: true });
      fs.writeFileSync(path.join(v2, "bin", "gman"), "#!/usr/bin/env node\n", { mode: 0o755 });
      fs.chmodSync(path.join(v2, "bin", "gman"), 0o755);
      fs.writeFileSync(path.join(v2, "package.json"), "{}\n");
      fs.chmodSync(v2, 0o700);
      fs.unlinkSync(L.currentLink);
      fs.symlinkSync(path.join("versions", "2.0.0"), L.currentLink);
      const priorRuntime = fs.readFileSync(L.runtimePath, "utf8");
      const priorManifest = fs.readFileSync(L.manifestPath, "utf8");
      fs.writeFileSync(runtimeBakOf(L), priorRuntime, { mode: 0o600 });
      fs.writeFileSync(manifestBakOf(L), priorManifest, { mode: 0o600 });
      const j = { attempt: "a", version: "1.0.0", expected_digest: a.sum, prior_current_version: "1.0.0", prior_current_digest: a.sum, prior_runtime_present: true, prior_runtime_digest: fp(priorRuntime), prior_manifest_present: true, prior_manifest_digest: fp(priorManifest), phase: "preparing" };
      fs.writeFileSync(L.installJournalPath, JSON.stringify(j), { mode: 0o600 });
      assert.strictEqual(await recoverInstall(L), "rolled_back");
      assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"), "prior pointer restored");
    });

    await check("a tampered backup fails its integrity check on restore (journal retained)", async () => {
      const L = freshEnv();
      const a = stage(L, "1.0.0");
      await installManagedRuntime({ L, version: "1.0.0", stagedDir: a.dir, expectedChecksum: a.sum, selfTest: noop });
      const priorManifest = fs.readFileSync(L.manifestPath, "utf8");
      fs.writeFileSync(manifestBakOf(L), priorManifest, { mode: 0o600 });
      fs.writeFileSync(runtimeBakOf(L), "TAMPERED", { mode: 0o600 }); // bytes won't match the recorded digest
      fs.unlinkSync(L.currentLink); // active null → rollback path
      const j = { attempt: "a", version: "1.0.0", expected_digest: a.sum, prior_current_version: "1.0.0", prior_current_digest: a.sum, prior_runtime_present: true, prior_runtime_digest: DIGEST0, prior_manifest_present: true, prior_manifest_digest: fp(priorManifest), phase: "preparing" };
      fs.writeFileSync(L.installJournalPath, JSON.stringify(j), { mode: 0o600 });
      await assert.rejects(recoverInstall(L), /integrity check/);
      assert.ok(fs.existsSync(L.installJournalPath), "journal retained on integrity failure");
    });

    await check("recovery is bound to the attempt+digest (a rejected reinstall does not 'complete')", async () => {
      const L = freshEnv();
      const a = stage(L, "artifact-A");
      await installManagedRuntime({ L, version: "1.0.0", stagedDir: a.dir, expectedChecksum: a.sum, selfTest: noop });
      const priorRuntime = fs.readFileSync(L.runtimePath, "utf8");
      // reinstall the same version with a different digest → promote integrity conflict
      const b = stage(L, "artifact-B");
      await assert.rejects(installManagedRuntime({ L, version: "1.0.0", stagedDir: b.dir, expectedChecksum: b.sum, selfTest: noop }), /different digest|refusing to overwrite/);
      assert.ok(fs.existsSync(L.installJournalPath), "failed-attempt journal present");
      // recovery must not mistake the pre-existing v1 pointer for this attempt's commit
      assert.strictEqual(await recoverInstall(L), "rolled_back");
      assert.ok(!fs.existsSync(L.installJournalPath), "journal cleared after safe rollback");
      assert.strictEqual(computeDirChecksum(path.join(L.versionsDir, "1.0.0")), a.sum, "prior artifact A intact");
      assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"), "prior pointer intact");
      assert.strictEqual(fs.readFileSync(L.runtimePath, "utf8"), priorRuntime, "prior runtime restored");
      assert.ok(readManifest(L.manifestPath), "prior manifest preserved");
    });

    const baseJ = (a: { sum: string }) => ({ attempt: "a", version: "1.0.0", expected_digest: a.sum, prior_current_version: null, prior_current_digest: null, prior_runtime_present: false, prior_runtime_digest: null, prior_manifest_present: false, prior_manifest_digest: null });

    await check("committed recovery with a stale manifest reconciles it (version + bin/state), preserving metadata", async () => {
      const L = freshEnv();
      const a = stage(L, "1.0.0");
      await installManagedRuntime({ L, version: "1.0.0", stagedDir: a.dir, expectedChecksum: a.sum, selfTest: noop });
      // pre-existing stale-but-valid manifest (wrong version, missing bin/state, extra ownership + settings)
      writeManifest(L.manifestPath, { manifest_version: 1, recorder_version: "0.0.0", owned: ["credentials"], settings: { settings_path: "/repo/.claude/settings.local.json", header_fingerprint: "sha256:" + "a".repeat(64), hook_command_fingerprint: "sha256:" + "b".repeat(64) } });
      fs.writeFileSync(L.installJournalPath, JSON.stringify({ ...baseJ(a), phase: "committed" }), { mode: 0o600 });
      assert.strictEqual(await recoverInstall(L), "completed");
      const m = readManifest(L.manifestPath)!;
      assert.strictEqual(m.recorder_version, "1.0.0", "recorder_version reconciled");
      assert.ok(m.owned.includes("bin") && m.owned.includes("state") && m.owned.includes("credentials"), "bin/state added, prior ownership preserved");
      assert.ok(m.settings && m.settings.settings_path === "/repo/.claude/settings.local.json", "settings metadata preserved");
    });

    await check("finalizing/completed with target drift reconciles or stops (never clears authority blindly)", async () => {
      const L = freshEnv();
      const a = stage(L, "1.0.0");
      await installManagedRuntime({ L, version: "1.0.0", stagedDir: a.dir, expectedChecksum: a.sum, selfTest: noop });
      fs.unlinkSync(L.currentLink); // drift: active no longer the target
      fs.writeFileSync(L.installJournalPath, JSON.stringify({ ...baseJ(a), phase: "finalizing", terminal_outcome: "completed" }), { mode: 0o600 });
      await assert.rejects(recoverInstall(L), /does not match the target/);
      assert.ok(fs.existsSync(L.installJournalPath), "authority retained on unreconcilable drift");
    });

    await check("finalizing/rolled_back re-restores on prior drift, and stops when backups are gone", async () => {
      // re-restore possible
      const L = freshEnv();
      const a = stage(L, "1.0.0");
      await installManagedRuntime({ L, version: "1.0.0", stagedDir: a.dir, expectedChecksum: a.sum, selfTest: noop });
      const priorRuntime = fs.readFileSync(L.runtimePath, "utf8");
      const priorManifest = fs.readFileSync(L.manifestPath, "utf8");
      fs.writeFileSync(runtimeBakOf(L), priorRuntime, { mode: 0o600 });
      fs.writeFileSync(manifestBakOf(L), priorManifest, { mode: 0o600 });
      fs.writeFileSync(L.runtimePath, JSON.stringify({ node_path: "/drift", node_version: "v22", node_major: 22 }), { mode: 0o600 }); // drift
      const jrb = { ...baseJ(a), prior_current_version: "1.0.0", prior_current_digest: a.sum, prior_runtime_present: true, prior_runtime_digest: fp(priorRuntime), prior_manifest_present: true, prior_manifest_digest: fp(priorManifest), phase: "finalizing", terminal_outcome: "rolled_back" };
      fs.writeFileSync(L.installJournalPath, JSON.stringify(jrb), { mode: 0o600 });
      assert.strictEqual(await recoverInstall(L), "rolled_back");
      assert.strictEqual(fs.readFileSync(L.runtimePath, "utf8"), priorRuntime, "prior runtime re-restored");

      // backups gone + drift → stop, journal retained
      const L2 = freshEnv();
      const a2 = stage(L2, "1.0.0");
      await installManagedRuntime({ L: L2, version: "1.0.0", stagedDir: a2.dir, expectedChecksum: a2.sum, selfTest: noop });
      fs.writeFileSync(L2.runtimePath, JSON.stringify({ node_path: "/drift2", node_version: "v22", node_major: 22 }), { mode: 0o600 }); // drift, no backup
      const jstop = { ...baseJ(a2), prior_current_version: "1.0.0", prior_current_digest: a2.sum, prior_runtime_present: true, prior_runtime_digest: fp(fs.readFileSync(L2.manifestPath, "utf8")), prior_manifest_present: false, prior_manifest_digest: null, phase: "finalizing", terminal_outcome: "rolled_back" };
      fs.writeFileSync(L2.installJournalPath, JSON.stringify(jstop), { mode: 0o600 });
      await assert.rejects(recoverInstall(L2), /backup is unavailable/);
      assert.ok(fs.existsSync(L2.installJournalPath), "journal retained when re-restore is impossible");
    });

    await check("terminal_outcome is required iff finalizing (schema rejection)", async () => {
      const L = freshEnv();
      const base = { attempt: "a", version: "1.0.0", expected_digest: DIGEST0, prior_current_version: null, prior_current_digest: null, prior_runtime_present: false, prior_runtime_digest: null, prior_manifest_present: false, prior_manifest_digest: null };
      fs.writeFileSync(L.installJournalPath, JSON.stringify({ ...base, phase: "finalizing" }), { mode: 0o600 });
      await assert.rejects(recoverInstall(L), /finalizing journal requires a valid terminal_outcome/);
      fs.writeFileSync(L.installJournalPath, JSON.stringify({ ...base, phase: "preparing", terminal_outcome: "completed" }), { mode: 0o600 });
      await assert.rejects(recoverInstall(L), /terminal_outcome is only valid/);
      fs.unlinkSync(L.installJournalPath);
    });

    await check("uninstall removes owned paths and preserves evidence; --purge removes evidence", async () => {
      const L = freshEnv();
      await installV(L, "1.0.0");
      seedEvidence(L);
      const res = await uninstallManagedRuntime({ L });
      assert.ok(res.removed.includes(L.binDir) && res.removed.includes(L.stateDir));
      assert.ok(!fs.existsSync(L.binDir) && !fs.existsSync(L.stateDir), "managed runtime gone");
      assert.ok(evidencePresent(L), "evidence preserved");
      // reinstall + purge
      await installV(L, "1.0.0");
      seedEvidence(L);
      const purged = await uninstallManagedRuntime({ L, purge: true });
      assert.ok(!evidencePresent(L), "evidence purged");
      // The purge boundary also covers the installation identity + seq pair.
      assert.deepStrictEqual(purged.purged.sort(), [L.journalDir, L.queueDir, L.outboxDir, L.rawDir, L.installationIdPath, L.installationSeqPath].sort());
    });

    await check("the writer lock lives outside bin and stays held throughout uninstall (concurrency)", async () => {
      const L = freshEnv();
      await installV(L, "1.0.0");
      let blockedDuringCleanup = false;
      await uninstallManagedRuntime({
        L,
        __afterRemoveOwned: async () => {
          assert.ok(!fs.existsSync(L.binDir), "bin (old lock location) removed");
          assert.ok(fs.existsSync(L.lockFile), "writer lock survives bin removal");
          await assert.rejects(withWriterLock(L.lockFile, async () => {}, { retries: 0 }), LockHeldError);
          blockedDuringCleanup = true;
        },
      });
      assert.ok(blockedDuringCleanup, "a second writer was blocked while uninstall held the lock");
    });

    console.log(`\nmanaged-runtime: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
