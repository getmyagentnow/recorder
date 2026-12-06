// Migration-aware upgrade transaction.
//
// Order matches the contract: (0) a `preparing` phase claims the attempt and its
// checkpoint id before the checkpoint is published, so a crash between checkpoint
// publication and journal creation is recoverable (no orphan blocks retry);
// (1) the pre-switch self-test is non-mutating (run inside promote) and
// compatibility is decided before the pointer switch; (2) the pre-upgrade state
// is checkpointed; (3) the `current` pointer is switched (promote's commit
// point); (4) any state migration — including any state-schema change — is a
// state mutation, checkpointed, and either reversible or marks pointer rollback
// Unavailable; (5) the daemon does not begin capture until activation.
//
// Authority is durable and validated: the journal is read no-follow with owner/
// mode/schema/cross-field validation; the migration plan is bound to the attempt
// by identity, so a different plan cannot be substituted later; and pointer +
// schema invariants are reasserted before activation, finalization, and any
// recovery cleanup — a split state is never finalized.
import fs from "node:fs";
import path from "node:path";
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { currentTarget, swapCurrent, assertVersionDir } from "./promote.ts";
import { createCheckpoint, removeCheckpoint, restoreCheckpoint, readStateSchema, writeStateSchema, CheckpointError } from "./checkpoint.ts";
import type { GmanLayout } from "../runtime/paths.ts";
import { randomBytes } from "node:crypto";

export type UpgradePhase = "preparing" | "checkpointed" | "promoted" | "migrating" | "migrated" | "activated" | "rolled_back";
const PHASES: readonly UpgradePhase[] = ["preparing", "checkpointed", "promoted", "migrating", "migrated", "activated", "rolled_back"];

// Transaction-control state files the orchestrator owns — a migration may never
// read, write, or list them, so a crashing migration cannot corrupt the very
// authority needed to recover from it.
const CONTROL_STATE_FILES = new Set(["upgrade-journal.json", "state-schema.json"]);

export class UpgradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpgradeError";
  }
}
/** State may be mutated into a form the prior version cannot read; a safe rollback is impossible. */
export class RollbackUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RollbackUnavailableError";
  }
}
/** A downgrade cannot safely read the current (newer) state schema. */
export class DowngradeUnsafeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DowngradeUnsafeError";
  }
}

/** A capability handed to a migration: it can touch state only — never evidence. */
export interface StateContext {
  listState(): string[];
  readState(name: string): Buffer | null;
  writeState(name: string, data: Buffer | string): void;
  readSchema(): number | null;
}

/** A migration the caller supplies; the orchestrator binds its identity to the attempt. */
export interface MigrationPlan {
  id: string; // stable identity, bound to the journal
  toStateSchema: number;
  mutatesState: boolean;
  reversible: boolean; // if it mutates state, can a checkpoint restore reverse it?
  apply: (ctx: StateContext) => void; // state-scoped; cannot reach journal/outbox/raw
}

interface UpgradeJournal {
  attempt: string;
  plan_id: string;
  from_version: string;
  to_version: string;
  from_state_schema: number | null;
  to_state_schema: number;
  checkpoint_id: string;
  phase: UpgradePhase;
  mutates: boolean; // declared: does this upgrade change state (incl. schema)?
  state_mutated: boolean; // observed: has the migration begun mutating state?
  rollback_available: boolean;
  reversible: boolean;
}

export function upgradeJournalPath(L: GmanLayout): string {
  return path.join(L.stateDir, "upgrade-journal.json");
}

const isSafeName = (n: string): boolean => /^[A-Za-z0-9._-]+$/.test(n) && n !== "." && n !== "..";

/** Validate every metadata field and return a frozen snapshot capturing apply by value. */
function freezePlan(plan: MigrationPlan): MigrationPlan {
  if (typeof plan?.id !== "string" || !plan.id) throw new UpgradeError("migration plan must carry a stable string id");
  if (typeof plan.apply !== "function") throw new UpgradeError("migration plan must provide an apply() function");
  if (typeof plan.mutatesState !== "boolean") throw new UpgradeError("migration plan mutatesState must be boolean");
  if (typeof plan.reversible !== "boolean") throw new UpgradeError("migration plan reversible must be boolean");
  if (!Number.isInteger(plan.toStateSchema) || plan.toStateSchema < 0) throw new UpgradeError("migration plan toStateSchema must be a non-negative integer");
  return Object.freeze({ id: plan.id, toStateSchema: plan.toStateSchema, mutatesState: plan.mutatesState, reversible: plan.reversible, apply: plan.apply });
}

/** A state migration is anything that changes state or the state schema. */
function willMutate(fromSchema: number | null, plan: MigrationPlan): boolean {
  return plan.mutatesState || plan.toStateSchema !== fromSchema;
}

function readStateNoFollow(p: string): Buffer {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new UpgradeError(`state member is not a regular file: ${p}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid) throw new UpgradeError(`state member is not owned by the current user: ${p}`);
    if ((st.mode & 0o777) !== 0o600) throw new UpgradeError(`state member has unsafe mode ${(st.mode & 0o777).toString(8)} (want 600): ${p}`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function stateContext(L: GmanLayout): StateContext {
  const resolve = (name: string): string => {
    if (typeof name !== "string" || !isSafeName(name) || !name.endsWith(".json")) throw new UpgradeError(`migration may only touch safe state/*.json names: ${name}`);
    if (CONTROL_STATE_FILES.has(name)) throw new UpgradeError(`migration may not touch transaction-control file: ${name}`);
    return path.join(L.stateDir, name);
  };
  return {
    listState: () => fs.readdirSync(L.stateDir).filter((n) => n.endsWith(".json") && !CONTROL_STATE_FILES.has(n)),
    readState: (name) => {
      const p = resolve(name);
      return safeLstat(p) ? readStateNoFollow(p) : null;
    },
    writeState: (name, data) => safeWriteFileAtomic(resolve(name), typeof data === "string" ? data : data, { mode: 0o600 }),
    readSchema: () => readStateSchema(L),
  };
}

/** A downgrade to a version that reads schemas up to `targetReadsUpTo` must not run against newer state. */
export function assertDowngradeSafe(L: GmanLayout, targetReadsUpTo: number): void {
  const cur = readStateSchema(L);
  if (cur != null && cur > targetReadsUpTo) {
    throw new DowngradeUnsafeError(`current state schema ${cur} is newer than the target can read (${targetReadsUpTo}); stop-and-report (no destructive auto-migrate)`);
  }
}

export type RollbackOutcome = "rolled_back_pointer" | "rolled_back_restored";
export type RecoverOutcome = "idle" | "rolled_back" | "rolled_forward";

export class UpgradeOrchestrator {
  // The actual migration object is bound in-process; migrate() consumes it and
  // accepts no replacement, so a different apply() cannot be substituted. A
  // reopened process (no bound plan) at `promoted` recovers by rolling back.
  private boundPlan: MigrationPlan | null = null;

  constructor(private readonly L: GmanLayout, private readonly journalPath: string = upgradeJournalPath(L)) {}

  // ---- durable, validated journal authority ----

  private readRaw(): UpgradeJournal | null {
    if (!safeLstat(this.journalPath)) return null;
    let fd: number;
    try {
      fd = fs.openSync(this.journalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (e: any) {
      if (e && e.code === "ELOOP") throw new UpgradeError(`refusing symlinked upgrade journal: ${this.journalPath}`);
      throw new UpgradeError(`upgrade journal unreadable (${e?.code ?? "?"}): ${this.journalPath}`);
    }
    let raw: string;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new UpgradeError(`upgrade journal is not a regular file: ${this.journalPath}`);
      const uid = typeof process.getuid === "function" ? process.getuid() : -1;
      if (uid >= 0 && st.uid !== uid) throw new UpgradeError(`upgrade journal is not owned by the current user: ${this.journalPath}`);
      if ((st.mode & 0o777) !== 0o600) throw new UpgradeError(`upgrade journal has unsafe mode ${(st.mode & 0o777).toString(8)} (want 600): ${this.journalPath}`);
      raw = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    let obj: any;
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new UpgradeError("upgrade journal is not valid JSON");
    }
    return validateJournal(obj);
  }

  private write(j: UpgradeJournal): void {
    validateJournal(j);
    safeWriteFileAtomic(this.journalPath, JSON.stringify(j, null, 2) + "\n", { mode: 0o600 });
  }
  private clear(): void {
    try {
      if (safeLstat(this.journalPath)) fs.unlinkSync(this.journalPath);
    } catch {
      /* fall through */
    }
    if (safeLstat(this.journalPath)) throw new UpgradeError(`upgrade journal could not be removed; a stale upgrade remains: ${this.journalPath}`);
    fsyncDirDurable(this.L.stateDir, "upgrade journal removal");
  }
  private require(expected: UpgradePhase): UpgradeJournal {
    const j = this.readRaw();
    if ((j?.phase ?? "idle") !== expected) throw new UpgradeError(`invalid upgrade transition: expected '${expected}', have '${j?.phase ?? "idle"}'`);
    return j!;
  }
  phase(): UpgradePhase | "idle" {
    return this.readRaw()?.phase ?? "idle";
  }

  private fromVersionDir(fromVersion: string): string {
    return path.join(this.L.versionsDir, fromVersion);
  }

  /** Claim the attempt, checkpoint the pre-upgrade state; the pointer is not moved. */
  begin(toVersion: string, plan: MigrationPlan): void {
    if (this.readRaw()) throw new UpgradeError("an upgrade is already in progress; recover() first");
    // Snapshot the plan (incl. the apply function) into a frozen internal copy so
    // a later mutation of the caller's object cannot substitute migration code.
    const bound = freezePlan(plan);
    const cur = currentTarget(this.L);
    if (!cur) throw new UpgradeError("no active version to upgrade from");
    const fromVersion = path.basename(cur);
    if (fromVersion === toVersion) throw new UpgradeError("target version equals the current version");
    const fromSchema = readStateSchema(this.L);
    if (!bound.mutatesState && bound.toStateSchema !== fromSchema) {
      throw new UpgradeError(`a non-mutating plan must not change the state schema (${fromSchema} → ${bound.toStateSchema})`);
    }
    const mutates = willMutate(fromSchema, bound);
    const attempt = randomBytes(8).toString("hex");
    const checkpointId = `pre-${fromVersion}-to-${toVersion}`;
    const base: UpgradeJournal = {
      attempt,
      plan_id: bound.id,
      from_version: fromVersion,
      to_version: toVersion,
      from_state_schema: fromSchema,
      to_state_schema: bound.toStateSchema,
      checkpoint_id: checkpointId,
      phase: "preparing",
      mutates,
      state_mutated: false,
      rollback_available: true,
      reversible: bound.reversible,
    };
    // preparing first — the journal owns the checkpoint id before it is published.
    this.write(base);
    removeCheckpoint(this.L, checkpointId); // clear any orphan from a prior crashed attempt
    createCheckpoint(this.L, checkpointId, { fromVersion, fromStateSchema: fromSchema });
    this.write({ ...base, phase: "checkpointed" });
    this.boundPlan = bound; // bind the frozen migration snapshot to this live attempt
  }

  /** Switch the `current` pointer to the promoted version (the commit point). */
  promoteTo(promoteFn: () => void): void {
    const j = this.require("checkpointed");
    promoteFn(); // caller runs promote() with its non-mutating self-test
    const cur = currentTarget(this.L);
    if (!cur || path.basename(cur) !== j.to_version) throw new UpgradeError("pointer did not switch to the target version");
    this.write({ ...j, phase: "promoted" });
  }

  /**
   * Apply the migration bound at begin() — no replacement plan is accepted, so a
   * different apply() cannot be substituted for the one whose metadata was
   * recorded. Any state/schema change is a mutation. A reopened process has no
   * bound plan and must recover (which rolls back from `promoted`) instead.
   */
  migrate(): void {
    const j = this.require("promoted");
    const plan = this.boundPlan;
    if (!plan) throw new UpgradeError("no in-process migration is bound (process was reopened); recover() to roll back from 'promoted'");
    if (plan.id !== j.plan_id || plan.toStateSchema !== j.to_state_schema || plan.reversible !== j.reversible) {
      throw new UpgradeError("bound migration plan is inconsistent with the journal");
    }
    if (j.mutates) {
      // Mark before applying: once migration begins, state may already differ.
      this.write({ ...j, phase: "migrating", state_mutated: true, rollback_available: j.reversible });
      plan.apply(stateContext(this.L)); // state-scoped capability (no control files)
      writeStateSchema(this.L, j.to_state_schema);
      this.write({ ...j, phase: "migrated", state_mutated: true, rollback_available: j.reversible });
    } else {
      // genuinely non-mutating: schema unchanged (enforced at begin), no side effects.
      this.write({ ...j, phase: "migrated", state_mutated: false, rollback_available: true });
    }
  }

  /** Mark the daemon's durable commit; reassert invariants first — never activate a split. */
  activate(): void {
    const j = this.require("migrated");
    this.assertUpgradedConsistent(j);
    this.write({ ...j, phase: "activated" });
  }

  /** Complete the upgrade; reassert invariants first. The checkpoint is retained for cleanup. */
  finalize(): void {
    const j = this.require("activated");
    this.assertUpgradedConsistent(j);
    this.clear();
  }

  /** Pointer must be at to_version and installed schema must equal to_state_schema. */
  private assertUpgradedConsistent(j: UpgradeJournal): void {
    const cur = currentTarget(this.L);
    if (!cur || path.basename(cur) !== j.to_version) {
      throw new RollbackUnavailableError(`pointer is not on the target version (${j.to_version}); refusing to finalize a split state`);
    }
    const schema = readStateSchema(this.L);
    if (schema !== j.to_state_schema) {
      throw new RollbackUnavailableError(`installed state schema ${schema} != expected ${j.to_state_schema}; refusing to finalize a split state`);
    }
  }

  /**
   * Roll back per the migration-aware rule. Pointer-only when no state was
   * mutated; checkpoint-restore when a reversible migration ran; stop-and-report
   * (journal + checkpoint retained) when state may be irreversibly mutated.
   */
  rollback(): RollbackOutcome {
    const j = this.readRaw();
    if (!j) throw new UpgradeError("no upgrade in progress to roll back");
    if (j.state_mutated && !j.rollback_available) {
      throw new RollbackUnavailableError(`state may be irreversibly migrated (${j.from_state_schema} → ${j.to_state_schema}); pointer rollback unavailable — stop-and-report (checkpoint '${j.checkpoint_id}' retained)`);
    }
    this.rollBackTo(j, /* restore */ j.state_mutated);
    return j.state_mutated ? "rolled_back_restored" : "rolled_back_pointer";
  }

  /**
   * Restore (if needed) and revert the pointer, then advance the journal to the
   * terminal `rolled_back` phase before removing the checkpoint — so the last
   * recovery copy is never deleted while an earlier phase still needs it. If the
   * process crashes between, recovery re-enters `rolled_back` and finishes the
   * idempotent cleanup.
   */
  private rollBackTo(j: UpgradeJournal, restore: boolean): void {
    if (restore) restoreCheckpoint(this.L, j.checkpoint_id);
    this.pointerBackTo(j.from_version);
    this.write({ ...j, phase: "rolled_back" }); // state + pointer reverted; only cleanup remains
    this.finishRollbackCleanup(j);
  }

  /** True iff the pointer is on from_version and the installed schema is from_state_schema. */
  private isRolledBackConsistent(j: UpgradeJournal): boolean {
    const cur = currentTarget(this.L); // validates the pointer (throws on tamper)
    if (!cur || path.basename(cur) !== j.from_version) return false;
    return readStateSchema(this.L) === j.from_state_schema;
  }

  /**
   * Terminal cleanup: Prove the rolled-back pointer + schema equal the recorded
   * pre-upgrade state before deleting the last recovery copy. If they drifted and
   * the checkpoint still exists, re-restore + revert and re-check; if the
   * checkpoint is already gone and state is inconsistent, stop with the journal
   * retained. Only a proven-consistent state removes the checkpoint and clears.
   */
  private finishRollbackCleanup(j: UpgradeJournal): void {
    if (!this.isRolledBackConsistent(j)) {
      const cpDir = path.join(this.L.checkpointsDir, j.checkpoint_id);
      if (!safeLstat(cpDir)) {
        throw new RollbackUnavailableError(`rolled-back state drifted (expected version ${j.from_version} / schema ${j.from_state_schema}) and the checkpoint is gone — stop-and-report (journal retained)`);
      }
      restoreCheckpoint(this.L, j.checkpoint_id);
      this.pointerBackTo(j.from_version);
      if (!this.isRolledBackConsistent(j)) {
        throw new RollbackUnavailableError(`could not reconcile rolled-back state to the pre-upgrade baseline — stop-and-report (journal + checkpoint retained)`);
      }
    }
    removeCheckpoint(this.L, j.checkpoint_id); // tolerant of an already-removed checkpoint; fsyncs
    this.clear();
  }

  private pointerBackTo(fromVersion: string): void {
    const cur = currentTarget(this.L);
    if (!cur || path.basename(cur) !== fromVersion) {
      assertVersionDir(this.L, this.fromVersionDir(fromVersion)); // validate before switching
      swapCurrent(this.L, this.fromVersionDir(fromVersion));
    }
  }

  /** Roll the pointer forward to to_version and require the migrated schema; else stop-and-report. */
  private reconcileForward(j: UpgradeJournal): void {
    const cur = currentTarget(this.L);
    if (!cur || path.basename(cur) !== j.to_version) {
      const toDir = this.fromVersionDir(j.to_version);
      try {
        assertVersionDir(this.L, toDir);
      } catch {
        throw new RollbackUnavailableError(`cannot roll forward: target version ${j.to_version} is missing/invalid; stop-and-report (journal retained)`);
      }
      swapCurrent(this.L, toDir);
    }
    this.assertUpgradedConsistent(j);
  }

  /**
   * Converge after an interruption from the validated journal + actual state.
   * A pre-switch or pre-migration interruption rolls back; an interrupted
   * reversible migration restores; an interrupted irreversible migration stops
   * and reports; a completed migration rolls forward only after the pointer and
   * schema invariants are reasserted — a split state is never finalized.
   */
  recover(): RecoverOutcome {
    const j = this.readRaw();
    if (!j) return "idle";
    switch (j.phase) {
      case "rolled_back": // crash during terminal cleanup → reassert + finish idempotently
        this.finishRollbackCleanup(j);
        return "rolled_back";
      case "preparing": // crash around checkpoint publication → discard the orphan
      case "checkpointed": // crash before the pointer switch → nothing durable changed
      case "promoted": // pointer switched, no migration, not activated → not durably committed
        this.rollBackTo(j, /* restore */ false);
        return "rolled_back";
      case "migrating": // crash DURING migration — state may be partially mutated
        if (!j.reversible) {
          throw new RollbackUnavailableError(`migration was interrupted and is irreversible; state may be inconsistent — stop-and-report (checkpoint '${j.checkpoint_id}' retained)`);
        }
        this.rollBackTo(j, /* restore */ true);
        return "rolled_back";
      case "migrated": // migration completed → complete forward, but only if consistent
      case "activated":
        this.reconcileForward(j); // throws RollbackUnavailableError on a split state
        this.clear();
        return "rolled_forward";
    }
  }
}

function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

/** fsync a directory after a durability-critical change; a failure is surfaced, not swallowed. */
function fsyncDirDurable(dir: string, op: string): void {
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch {
    throw new UpgradeError(`could not open ${dir} to fsync after ${op}`);
  }
  try {
    fs.fsyncSync(fd);
  } catch {
    throw new UpgradeError(`directory fsync failed after ${op}; not durable: ${dir}`);
  } finally {
    fs.closeSync(fd);
  }
}

function validateJournal(o: any): UpgradeJournal {
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new UpgradeError("upgrade journal is not an object");
  const strs = ["attempt", "plan_id", "from_version", "to_version", "checkpoint_id"] as const;
  for (const k of strs) if (typeof o[k] !== "string" || !o[k]) throw new UpgradeError(`upgrade journal field '${k}' is missing`);
  if (!isSafeName(o.checkpoint_id)) throw new UpgradeError(`upgrade journal checkpoint_id is unsafe: ${o.checkpoint_id}`);
  if (!PHASES.includes(o.phase)) throw new UpgradeError(`upgrade journal phase is invalid: ${String(o.phase)}`);
  if (!(o.from_state_schema === null || (Number.isInteger(o.from_state_schema) && o.from_state_schema >= 0))) throw new UpgradeError("upgrade journal from_state_schema invalid");
  if (!(Number.isInteger(o.to_state_schema) && o.to_state_schema >= 0)) throw new UpgradeError("upgrade journal to_state_schema invalid");
  for (const k of ["mutates", "state_mutated", "rollback_available", "reversible"] as const) {
    if (typeof o[k] !== "boolean") throw new UpgradeError(`upgrade journal field '${k}' must be boolean`);
  }
  // cross-field invariants
  if (o.from_version === o.to_version) throw new UpgradeError("upgrade journal from_version equals to_version");
  if (!o.mutates && o.to_state_schema !== o.from_state_schema) throw new UpgradeError("upgrade journal marks non-mutating but changes the schema");
  if (o.state_mutated && !o.mutates) throw new UpgradeError("upgrade journal marks state_mutated without mutates");
  if (o.state_mutated && o.rollback_available !== o.reversible) throw new UpgradeError("upgrade journal rollback_available must equal reversible once state is mutated");
  return {
    attempt: o.attempt,
    plan_id: o.plan_id,
    from_version: o.from_version,
    to_version: o.to_version,
    from_state_schema: o.from_state_schema,
    to_state_schema: o.to_state_schema,
    checkpoint_id: o.checkpoint_id,
    phase: o.phase,
    mutates: o.mutates,
    state_mutated: o.state_mutated,
    rollback_available: o.rollback_available,
    reversible: o.reversible,
  };
}
