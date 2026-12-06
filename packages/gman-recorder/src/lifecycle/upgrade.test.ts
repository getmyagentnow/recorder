// Checkpoint + migration-aware rollback proofs:
// atomic checkpoint integrity, the pointer-only vs restore vs stop-and-report
// rollback rule, downgrade safety, and interruption recovery at every boundary.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { promote, computeDirChecksum, currentTarget, swapCurrent } from "./promote.ts";
import { createCheckpoint, verifyCheckpoint, restoreCheckpoint, removeCheckpoint, readStateSchema, writeStateSchema, CheckpointError } from "./checkpoint.ts";
import { UpgradeOrchestrator, assertDowngradeSafe, upgradeJournalPath, UpgradeError, RollbackUnavailableError, DowngradeUnsafeError, type MigrationPlan, type UpgradePhase } from "./rollback.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-upgrade-"));
let seq = 0;
function stage(L: GmanLayout, tag: string): string {
  const dir = path.join(L.stagingDir, `stage.${seq++}`);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "gman"), `#!/usr/bin/env node\nconsole.log('${tag}')\n`, { mode: 0o755 });
  fs.chmodSync(path.join(dir, "bin", "gman"), 0o755);
  fs.writeFileSync(path.join(dir, "package.json"), `{"name":"@gman-ai/recorder","tag":"${tag}"}\n`);
  return dir;
}
function promoteVersion(L: GmanLayout, version: string, tag: string) {
  const s = stage(L, tag);
  promote({ layout: L, version, stagedDir: s, expectedChecksum: computeDirChecksum(s) });
}
let envN = 0;
/** Fresh managed home with v1 promoted + seeded state (schema 1). */
function freshEnv(): GmanLayout {
  const parent = path.join(tmp, `e${envN++}`);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const L = ensureLayout(path.join(parent, ".gman"));
  safeWriteFileAtomic(L.runtimePath, JSON.stringify({ node_path: "/usr/bin/node", node_version: "v22.22.3", node_major: 22 }) + "\n", { mode: 0o600 });
  writeStateSchema(L, 1);
  promoteVersion(L, "1.0.0", "v1");
  return L;
}
const ver = (L: GmanLayout) => path.basename(currentTarget(L)!);
const reversiblePlan = (): MigrationPlan => ({
  id: "mig-v2",
  toStateSchema: 2,
  mutatesState: true,
  reversible: true,
  apply: (ctx) => ctx.writeState("worker-state.json", JSON.stringify({ migrated: true }) + "\n"),
});
const irreversiblePlan = (): MigrationPlan => ({ ...reversiblePlan(), reversible: false });
const noMutatePlan = (): MigrationPlan => ({ id: "noop", toStateSchema: 1, mutatesState: false, reversible: true, apply: () => {} });

try {
  // ---------- checkpoint ----------
  check("state schema round-trips; absent → null; corrupt → CheckpointError", () => {
    const L = freshEnv();
    assert.strictEqual(readStateSchema(L), 1);
    writeStateSchema(L, 3);
    assert.strictEqual(readStateSchema(L), 3);
    fs.writeFileSync(L.stateSchemaPath, "{not json", { mode: 0o600 });
    assert.throws(() => readStateSchema(L), CheckpointError);
    writeStateSchema(L, 1);
  });

  check("checkpoint snapshots state atomically, verifies, and excludes the upgrade journal", () => {
    const L = freshEnv();
    fs.writeFileSync(upgradeJournalPath(L), JSON.stringify({ phase: "checkpointed" }), { mode: 0o600 }); // reserved
    const cm = createCheckpoint(L, "cp1", { fromVersion: "1.0.0", fromStateSchema: 1 });
    const names = cm.files.map((f) => f.name).sort();
    assert.ok(names.includes("runtime.json") && names.includes("state-schema.json"), "state files captured");
    assert.ok(!names.includes("upgrade-journal.json"), "upgrade journal excluded from the snapshot");
    assert.deepStrictEqual(verifyCheckpoint(L, "cp1").id, "cp1");
    fs.unlinkSync(upgradeJournalPath(L));
  });

  check("checkpoint tamper is detected by verify (fingerprint mismatch)", () => {
    const L = freshEnv();
    createCheckpoint(L, "cp2", { fromVersion: "1.0.0", fromStateSchema: 1 });
    fs.writeFileSync(path.join(L.checkpointsDir, "cp2", "runtime.json"), "tampered", { mode: 0o600 });
    assert.throws(() => verifyCheckpoint(L, "cp2"), /integrity check/);
  });

  check("restore returns state to its pre-upgrade shape (added files removed, schema restored)", () => {
    const L = freshEnv();
    createCheckpoint(L, "cp3", { fromVersion: "1.0.0", fromStateSchema: 1 });
    safeWriteFileAtomic(path.join(L.stateDir, "worker-state.json"), "{}", { mode: 0o600 }); // migration-added
    writeStateSchema(L, 2);
    restoreCheckpoint(L, "cp3");
    assert.ok(!fs.existsSync(path.join(L.stateDir, "worker-state.json")), "added state file removed");
    assert.strictEqual(readStateSchema(L), 1, "schema restored");
  });

  // ---------- happy upgrade ----------
  check("full upgrade: checkpoint → promote → migrate → activate → finalize", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    assert.strictEqual(ver(L), "2.0.0");
    o.migrate();
    assert.strictEqual(readStateSchema(L), 2, "state migrated");
    o.activate();
    o.finalize();
    assert.strictEqual(o.phase(), "idle");
    assert.ok(!fs.existsSync(upgradeJournalPath(L)));
  });

  // ---------- rollback rule ----------
  check("rollback is pointer-only when no state was mutated", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", noMutatePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    assert.strictEqual(ver(L), "2.0.0");
    assert.strictEqual(o.rollback(), "rolled_back_pointer");
    assert.strictEqual(ver(L), "1.0.0", "pointer rolled back");
  });

  check("rollback restores the checkpoint when a reversible migration ran", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate();
    assert.strictEqual(readStateSchema(L), 2);
    assert.strictEqual(o.rollback(), "rolled_back_restored");
    assert.strictEqual(ver(L), "1.0.0", "pointer rolled back");
    assert.strictEqual(readStateSchema(L), 1, "state restored from checkpoint");
    assert.ok(!fs.existsSync(path.join(L.stateDir, "worker-state.json")), "migration-added state removed");
  });

  check("rollback stops-and-reports for an irreversible migration (journal + checkpoint retained)", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", irreversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate();
    assert.throws(() => o.rollback(), RollbackUnavailableError);
    assert.ok(fs.existsSync(upgradeJournalPath(L)), "journal retained for manual recovery");
    assert.ok(fs.existsSync(path.join(L.checkpointsDir, "pre-1.0.0-to-2.0.0")), "checkpoint retained");
  });

  check("downgrade to a version that cannot read newer state is refused", () => {
    const L = freshEnv();
    writeStateSchema(L, 2);
    assert.throws(() => assertDowngradeSafe(L, 1), DowngradeUnsafeError);
    assert.doesNotThrow(() => assertDowngradeSafe(L, 2)); // equal is fine
    writeStateSchema(L, 1);
  });

  // ---------- interruption recovery ----------
  const recloc = (L: GmanLayout) => new UpgradeOrchestrator(L); // fresh instance = "reopened after crash"

  check("recover: crash at 'checkpointed' (before pointer switch) → rolled back", () => {
    const L = freshEnv();
    new UpgradeOrchestrator(L).begin("2.0.0", reversiblePlan());
    assert.strictEqual(recloc(L).recover(), "rolled_back");
    assert.strictEqual(ver(L), "1.0.0");
    assert.ok(!fs.existsSync(upgradeJournalPath(L)));
  });

  check("recover: crash at 'promoted' (pointer switched, no migration) → pointer rolled back", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    assert.strictEqual(ver(L), "2.0.0");
    assert.strictEqual(recloc(L).recover(), "rolled_back");
    assert.strictEqual(ver(L), "1.0.0", "reverted to the prior version");
  });

  check("recover: crash while migrating, reversible → checkpoint restored + rolled back", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    // simulate a crash during migration: journal at 'migrating', state partially changed
    safeWriteFileAtomic(path.join(L.stateDir, "worker-state.json"), "{}", { mode: 0o600 });
    forceJournalPhase(L, "migrating", { state_mutated: true, rollback_available: true, reversible: true });
    assert.strictEqual(recloc(L).recover(), "rolled_back");
    assert.strictEqual(ver(L), "1.0.0");
    assert.strictEqual(readStateSchema(L), 1);
    assert.ok(!fs.existsSync(path.join(L.stateDir, "worker-state.json")), "partial migration undone");
  });

  check("recover: crash while migrating, irreversible → stop-and-report (journal retained)", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", irreversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    safeWriteFileAtomic(path.join(L.stateDir, "worker-state.json"), "{}", { mode: 0o600 });
    forceJournalPhase(L, "migrating", { state_mutated: true, rollback_available: false, reversible: false });
    assert.throws(() => recloc(L).recover(), RollbackUnavailableError);
    assert.ok(fs.existsSync(upgradeJournalPath(L)), "journal retained for manual recovery");
  });

  check("recover: crash after 'migrated' (before activate) → rolls forward to complete", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate(); // phase now 'migrated'
    assert.strictEqual(recloc(L).recover(), "rolled_forward");
    assert.strictEqual(ver(L), "2.0.0", "upgrade completed");
    assert.strictEqual(readStateSchema(L), 2);
    assert.ok(!fs.existsSync(upgradeJournalPath(L)));
  });

  check("recover: crash after 'activated' (before finalize) → finalizes forward", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate();
    o.activate();
    assert.strictEqual(recloc(L).recover(), "rolled_forward");
    assert.strictEqual(ver(L), "2.0.0");
    assert.ok(!fs.existsSync(upgradeJournalPath(L)));
  });

  // ---------- reproduced failures ----------
  check("a non-mutating plan that changes the schema is rejected (no schema drift on rollback)", () => {
    const L = freshEnv();
    const badPlan: MigrationPlan = { id: "sneaky", toStateSchema: 2, mutatesState: false, reversible: true, apply: () => {} };
    assert.throws(() => new UpgradeOrchestrator(L).begin("2.0.0", badPlan), /non-mutating plan must not change the state schema/);
    // a genuinely non-mutating rollback leaves the schema untouched
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", noMutatePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.rollback();
    assert.strictEqual(readStateSchema(L), 1, "schema unchanged");
    assert.strictEqual(ver(L), "1.0.0");
  });

  check("migrate() consumes the in-process bound plan — no substitute apply can be supplied", () => {
    const L = freshEnv();
    const marker = path.join(L.stateDir, "substituted.json");
    const o = new UpgradeOrchestrator(L);
    // begin binds the real (no-op-ish) migration; a would-be substitute writing
    // substituted.json is never given to the orchestrator — migrate() takes no plan.
    o.begin("2.0.0", { id: "mig-v2", toStateSchema: 2, mutatesState: true, reversible: true, apply: (ctx) => ctx.writeState("worker-state.json", "{}") });
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate();
    assert.ok(!fs.existsSync(marker), "no substituted migration ran");
    // a reopened process (no bound plan) at 'promoted' cannot migrate — it recovers by rolling back
    const L2 = freshEnv();
    const a = new UpgradeOrchestrator(L2);
    a.begin("2.0.0", reversiblePlan());
    a.promoteTo(() => promoteVersion(L2, "2.0.0", "v2"));
    const reopened = new UpgradeOrchestrator(L2);
    assert.throws(() => reopened.migrate(), /no in-process migration is bound/);
    assert.strictEqual(new UpgradeOrchestrator(L2).recover(), "rolled_back");
    assert.strictEqual(ver(L2), "1.0.0");
  });

  check("recovery reconciles a forced split (old pointer, new schema) forward, not by clearing", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate(); // schema now 2, phase migrated
    swapCurrent(L, path.join(L.versionsDir, "1.0.0")); // FORCE the split: pointer back to 1.0.0
    assert.strictEqual(new UpgradeOrchestrator(L).recover(), "rolled_forward");
    assert.strictEqual(ver(L), "2.0.0", "pointer reconciled to the migrated version");
    assert.strictEqual(readStateSchema(L), 2);
  });

  check("recovery stops-and-reports an unreconcilable split (target version gone)", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate();
    swapCurrent(L, path.join(L.versionsDir, "1.0.0"));
    fs.rmSync(path.join(L.versionsDir, "2.0.0"), { recursive: true, force: true }); // target now unrecoverable
    assert.throws(() => new UpgradeOrchestrator(L).recover(), RollbackUnavailableError);
    assert.ok(fs.existsSync(upgradeJournalPath(L)), "journal retained for manual recovery");
  });

  check("an unsafe upgrade journal (symlink / wrong mode) is refused, not trusted", () => {
    const L = freshEnv();
    const jp = upgradeJournalPath(L);
    const ext = path.join(tmp, `ext-journal-${envN}.json`);
    fs.writeFileSync(ext, JSON.stringify({ phase: "promoted" }), { mode: 0o644 });
    fs.symlinkSync(ext, jp);
    assert.throws(() => new UpgradeOrchestrator(L).recover(), /symlinked upgrade journal/);
    fs.unlinkSync(jp);
    fs.writeFileSync(jp, JSON.stringify({ phase: "promoted" }));
    fs.chmodSync(jp, 0o644);
    assert.throws(() => new UpgradeOrchestrator(L).recover(), /unsafe mode/);
    fs.unlinkSync(jp);
  });

  check("a crash between checkpoint publish and phase advance (preparing) is recoverable, unblocks retry", () => {
    const L = freshEnv();
    // simulate the preparing crash: journal at 'preparing' + a published checkpoint
    const cpId = "pre-1.0.0-to-2.0.0";
    createCheckpoint(L, cpId, { fromVersion: "1.0.0", fromStateSchema: 1 });
    fs.writeFileSync(
      upgradeJournalPath(L),
      JSON.stringify({ attempt: "a1", plan_id: "mig-v2", from_version: "1.0.0", to_version: "2.0.0", from_state_schema: 1, to_state_schema: 2, checkpoint_id: cpId, phase: "preparing", mutates: true, state_mutated: false, rollback_available: true, reversible: true }),
      { mode: 0o600 }
    );
    // a fresh begin() must refuse until recovery
    assert.throws(() => new UpgradeOrchestrator(L).begin("2.0.0", reversiblePlan()), /already in progress/);
    assert.strictEqual(new UpgradeOrchestrator(L).recover(), "rolled_back");
    assert.ok(!fs.existsSync(path.join(L.checkpointsDir, cpId)), "orphan checkpoint cleaned");
    // retry now succeeds
    new UpgradeOrchestrator(L).begin("2.0.0", reversiblePlan());
    assert.strictEqual(new UpgradeOrchestrator(L).phase(), "checkpointed");
  });

  check("restore removes a migration-added directory named like a state file, then verifies membership", () => {
    const L = freshEnv();
    createCheckpoint(L, "cpd", { fromVersion: "1.0.0", fromStateSchema: 1 });
    fs.mkdirSync(path.join(L.stateDir, "migration-added.json"), { mode: 0o700 }); // a directory masquerading as state
    restoreCheckpoint(L, "cpd");
    assert.ok(!fs.existsSync(path.join(L.stateDir, "migration-added.json")), "masquerading directory removed");
  });

  check("checkpoint removal is fail-closed (a survivor is a typed error)", () => {
    const L = freshEnv();
    createCheckpoint(L, "cprm", { fromVersion: "1.0.0", fromStateSchema: 1 });
    fs.chmodSync(L.checkpointsDir, 0o500); // directory entries can no longer be removed
    try {
      assert.throws(() => removeCheckpoint(L, "cprm"), CheckpointError);
    } finally {
      fs.chmodSync(L.checkpointsDir, 0o700);
    }
  });

  check("restore refuses to use unverified bytes (tampered checkpoint fails)", () => {
    const L = freshEnv();
    createCheckpoint(L, "cpt", { fromVersion: "1.0.0", fromStateSchema: 1 });
    fs.writeFileSync(path.join(L.checkpointsDir, "cpt", "runtime.json"), "tampered", { mode: 0o600 });
    assert.throws(() => restoreCheckpoint(L, "cpt"), /integrity check/);
  });

  check("a migration cannot touch evidence — the state capability confines it to state/*.json", () => {
    const L = freshEnv();
    const escapePlan: MigrationPlan = { id: "mig-v2", toStateSchema: 2, mutatesState: true, reversible: true, apply: (ctx) => ctx.writeState("../raw/evil.json", "x") };
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", escapePlan);
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    assert.throws(() => o.migrate(), /may only touch safe state/);
    assert.ok(!fs.existsSync(path.join(L.rawDir, "evil.json")), "evidence untouched");
  });

  check("a checkpoint manifest that omits a present member fails verification", () => {
    const L = freshEnv();
    createCheckpoint(L, "cpm", { fromVersion: "1.0.0", fromStateSchema: 1 });
    // remove state-schema.json from the manifest while leaving the file in the dir
    const mp = path.join(L.checkpointsDir, "cpm", "checkpoint.json");
    const cm = JSON.parse(fs.readFileSync(mp, "utf8"));
    cm.files = cm.files.filter((f: any) => f.name !== "state-schema.json");
    fs.writeFileSync(mp, JSON.stringify(cm), { mode: 0o600 });
    fs.chmodSync(mp, 0o600);
    assert.throws(() => verifyCheckpoint(L, "cpm"), /membership does not match/);
    assert.throws(() => restoreCheckpoint(L, "cpm"), /membership does not match/);
  });

  check("an interruption between rolled_back and cleanup converges (checkpoint may already be gone)", () => {
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate(); // schema 2, checkpoint present
    // simulate: state+pointer already reverted, journal advanced to terminal phase,
    // and the checkpoint already deleted — the exact crash window from the report.
    restoreCheckpoint(L, "pre-1.0.0-to-2.0.0");
    swapCurrent(L, path.join(L.versionsDir, "1.0.0"));
    removeCheckpoint(L, "pre-1.0.0-to-2.0.0");
    forceJournalPhase(L, "rolled_back", { state_mutated: true, rollback_available: true, reversible: true });
    assert.strictEqual(new UpgradeOrchestrator(L).recover(), "rolled_back");
    assert.ok(!fs.existsSync(upgradeJournalPath(L)), "terminal cleanup converged");
    assert.strictEqual(ver(L), "1.0.0");
    assert.strictEqual(readStateSchema(L), 1);
  });

  check("a migration cannot overwrite its own transaction authority (journal / schema files)", () => {
    for (const control of ["upgrade-journal.json", "state-schema.json"]) {
      const L = freshEnv();
      const plan: MigrationPlan = { id: "mig-v2", toStateSchema: 2, mutatesState: true, reversible: true, apply: (ctx) => ctx.writeState(control, "corrupt") };
      const o = new UpgradeOrchestrator(L);
      o.begin("2.0.0", plan);
      o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
      assert.throws(() => o.migrate(), /transaction-control file/, `blocks writing ${control}`);
      // the journal is still valid authority → recovery can converge
      assert.doesNotThrow(() => new UpgradeOrchestrator(L).phase());
    }
  });

  check("mutating the caller's plan object after begin cannot substitute migration code", () => {
    const L = freshEnv();
    const substituted = path.join(L.stateDir, "substituted.json");
    const plan: MigrationPlan = { id: "mig-v2", toStateSchema: 2, mutatesState: true, reversible: true, apply: (ctx) => ctx.writeState("worker-state.json", "{}") };
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", plan);
    plan.apply = (ctx) => ctx.writeState("substituted.json", "x"); // adversary mutates the same object
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate();
    assert.ok(!fs.existsSync(substituted), "the frozen snapshot ran, not the substituted apply");
    assert.ok(fs.existsSync(path.join(L.stateDir, "worker-state.json")), "the original migration ran");
  });

  check("terminal rolled_back recovery reasserts pointer+schema before deleting the checkpoint", () => {
    // (a) checkpoint present, schema drifted after the terminal phase → re-restore + converge
    const L = freshEnv();
    const o = new UpgradeOrchestrator(L);
    o.begin("2.0.0", reversiblePlan());
    o.promoteTo(() => promoteVersion(L, "2.0.0", "v2"));
    o.migrate();
    restoreCheckpoint(L, "pre-1.0.0-to-2.0.0"); // establish the rolled-back baseline
    swapCurrent(L, path.join(L.versionsDir, "1.0.0"));
    forceJournalPhase(L, "rolled_back", { state_mutated: true, rollback_available: true, reversible: true });
    writeStateSchema(L, 2); // Force drift after the durable terminal phase (checkpoint still present)
    assert.strictEqual(new UpgradeOrchestrator(L).recover(), "rolled_back");
    assert.strictEqual(readStateSchema(L), 1, "re-restored to the pre-upgrade schema, not left drifted");
    assert.strictEqual(ver(L), "1.0.0");
    assert.ok(!fs.existsSync(upgradeJournalPath(L)));

    // (b) checkpoint absent + inconsistent state → stop-and-report, journal retained
    const L2 = freshEnv();
    const p = new UpgradeOrchestrator(L2);
    p.begin("2.0.0", reversiblePlan());
    p.promoteTo(() => promoteVersion(L2, "2.0.0", "v2"));
    p.migrate(); // schema now 2
    swapCurrent(L2, path.join(L2.versionsDir, "1.0.0")); // pointer 1.0.0 but schema 2 → inconsistent
    removeCheckpoint(L2, "pre-1.0.0-to-2.0.0"); // the last recovery copy is gone
    forceJournalPhase(L2, "rolled_back", { state_mutated: true, rollback_available: true, reversible: true });
    assert.throws(() => new UpgradeOrchestrator(L2).recover(), RollbackUnavailableError);
    assert.ok(fs.existsSync(upgradeJournalPath(L2)), "journal retained for manual recovery");
  });

  console.log(`\nupgrade: ${passed} checks passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

/** Rewrite the upgrade journal to a specific phase to model a mid-transaction crash. */
function forceJournalPhase(L: GmanLayout, phase: UpgradePhase, flags: { state_mutated: boolean; rollback_available: boolean; reversible: boolean }) {
  const p = upgradeJournalPath(L);
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  fs.writeFileSync(p, JSON.stringify({ ...j, phase, ...flags }), { mode: 0o600 });
  fs.chmodSync(p, 0o600);
}
