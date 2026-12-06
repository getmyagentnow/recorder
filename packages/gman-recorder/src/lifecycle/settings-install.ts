// Settings + secret placement + Claude Code
// hook, as a validated, evidence-driven, crash- and concurrency-safe transaction.
//
// Durable authority (the journal, carrying an attempt nonce) is established before
// the first secret-bearing backup, in a distinct "capturing" phase whose recovery
// simply discards any partial backups — no target has been mutated yet. Once every
// prior file is frozen into a fingerprinted backup, the journal advances to
// "preparing" and mutations begin. Both install and uninstall run the same flow:
// contained snapshot → pure plan → journal the exact result → apply that exact
// plan with CAS. Each pure planner consumes the snapshot bytes (never re-reading
// the path), the resulting {fingerprint,mode} (or planned removal) is predeclared
// in the journal before the effect runs, and the executor writes exactly the
// planned bytes — CAS-bound to the full snapshot State (presence + fingerprint +
// mode) immediately before rename — so the effect can never produce a state that
// differs from j.written. Rollback restores a target only when it equals the
// frozen prior state or its exact predeclared outcome; anything else stops with
// the journal + backups retained. The install commit is bound to the attempt
// nonce recorded in the manifest; the uninstall commit is evidence-driven (every
// planned outcome, including removals and the manifest relinquish, holds). A
// .claude directory this attempt creates is recorded in the journal before the
// mkdir and removed again on rollback while still empty. Secret-bearing targets
// (local, receiver) must be owned regular 0600 files before a single byte is
// consumed at capture; recovery reads stay any-mode so a mode-drifted owned file
// can be classified and repaired. All paths are re-derived canonically and walked
// no-follow (trusted root) immediately before every read/write/remove.
//
// Locking: these primitives do not acquire the writer lock themselves — the
// composed lifecycle (compose.ts) holds one writer lock across the entire
// operation (runtime + settings phases together).
import path from "node:path";
import fs from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { resolveMainCheckoutSettings } from "../settings/resolve-settings-path.ts";
import { isIgnored, isTracked, assertUntrackedAndIgnored, planLocalExclude, planRemoveLocalExclude } from "../settings/preflight.ts";
import { headerFingerprintFor, placementPlan, planRemoveOtelBlock, foreignOtelKeys, fingerprint } from "../settings/secret-placement.ts";
import { receiverPortContent } from "../runtime/receiver-config.ts";
import { planClaudeHooks, planRemoveClaudeHooks } from "../settings/claude-hooks.ts";
import { LOCKED_HOOK_EVENTS } from "../../../gman-hooks/src/install/settings.ts";
import { shellJoin, shellQuote } from "../settings/shell-quote.ts";
import { safeWriteFileAtomic, assertContainedNoFollow, ensureSafeDir } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists, readOwnedRawIfExists } from "../runtime/secure-io.ts";
import { readManifest, writeManifest, type Manifest } from "../runtime/manifest.ts";
import { currentLauncher, stableLauncherPath } from "./promote.ts";
import type { GmanLayout } from "../runtime/paths.ts";
import type { AgentAdapter } from "../adapter/registry.ts";

export class SettingsInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsInstallError";
  }
}
/** Failed before transaction authority began — nothing was journaled or mutated. */
export class SettingsPreflightError extends SettingsInstallError {
  constructor(message: string) {
    super(message);
    this.name = "SettingsPreflightError";
  }
}
/** Failed, and the rollback + terminal cleanup completed durably (artifacts cleared, state dir fsynced). */
export class SettingsRolledBackError extends SettingsInstallError {
  constructor(message: string) {
    super(message);
    this.name = "SettingsRolledBackError";
  }
}
/** The transaction's state is unresolved or its terminal durability is unknown — recovery required; never compensate. */
export class SettingsRecoveryRequiredError extends SettingsInstallError {
  constructor(message: string) {
    super(message);
    this.name = "SettingsRecoveryRequiredError";
  }
}

const SHA = /^sha256:[0-9a-f]{64}$/;
const fpBytes = (b: Buffer): string => "sha256:" + createHash("sha256").update(b).digest("hex");
const journalPath = (L: GmanLayout) => path.join(L.stateDir, "settings-journal.json");
const bakPath = (L: GmanLayout, key: string) => path.join(L.stateDir, `.si-${key}.bak`);
const perEventCommands = (baseCmd: string): string[] => LOCKED_HOOK_EVENTS.map((e) => `${baseCmd} ${shellQuote(e)}`);

type TargetKey = "local" | "shared" | "exclude" | "manifest" | "receiver" | "commit" | "port";
const TARGET_KEYS: TargetKey[] = ["local", "shared", "exclude", "manifest", "receiver", "commit", "port"];
type Targets = Record<TargetKey, { pathAbs: string; root: string }>;

function canonicalTargets(L: GmanLayout, cwd: string): Targets {
  const r = resolveMainCheckoutSettings(cwd);
  return {
    local: { pathAbs: r.settingsLocalPath, root: r.mainWorktreeRoot },
    shared: { pathAbs: path.join(r.mainWorktreeRoot, ".claude", "settings.json"), root: r.mainWorktreeRoot },
    exclude: { pathAbs: r.excludePath, root: r.mainWorktreeRoot },
    manifest: { pathAbs: L.manifestPath, root: L.root },
    receiver: { pathAbs: path.join(L.stateDir, "otlp-secret.json"), root: L.root },
    commit: { pathAbs: path.join(L.stateDir, "placement-commit.json"), root: L.root },
    port: { pathAbs: path.join(L.stateDir, "receiver.json"), root: L.root },
  };
}

interface State {
  fingerprint: string;
  mode: number;
}
// Secret-bearing targets: an existing file must be an owned regular 0600 file
// before a single byte of it is consumed, copied, or backed up (the pre-read
// rule placeOtlpSecret enforced, kept here now that placement is inlined).
const SENSITIVE_MODE: Partial<Record<TargetKey, number>> = { local: 0o600, receiver: 0o600 };
/** No-follow full-component-walk read; an intermediate symlink is refused, not followed. */
function readContained(t: { pathAbs: string; root: string }, key?: TargetKey): { bytes: Buffer; mode: number } | null {
  try {
    assertContainedNoFollow(t.pathAbs, t.root);
  } catch (e: any) {
    // A missing intermediate component after a fully-validated walk is a safe
    // proof of absence (e.g. .claude/ not created yet) — not an unsafe path.
    if (/path component is missing/.test(e?.message ?? "")) return null;
    throw new SettingsInstallError(`unsafe path (${e?.message ?? e})`);
  }
  try {
    return readOwnedRawIfExists(t.pathAbs, key !== undefined ? SENSITIVE_MODE[key] : undefined);
  } catch (e: any) {
    throw new SettingsInstallError(`refusing to read '${key ?? t.pathAbs}': ${e?.message ?? e}`);
  }
}
function containedState(t: { pathAbs: string; root: string }): State | null {
  const r = readContained(t);
  return r ? { fingerprint: fpBytes(r.bytes), mode: r.mode } : null;
}
const statesEqual = (a: State | null, b: State | null): boolean => (a === null && b === null) || !!(a && b && a.fingerprint === b.fingerprint && a.mode === b.mode);
/** Presence + content equal, ignoring mode (a mode-only drift is still recognizable content). */
const sameContent = (a: State | null, b: State | null): boolean => (a === null && b === null) || !!(a && b && a.fingerprint === b.fingerprint);
/** No-follow-validated verified removal (containment walked immediately before unlink). */
function removeContained(t: { pathAbs: string; root: string }): void {
  if (!safeLstat(t.pathAbs)) return;
  try {
    assertContainedNoFollow(t.pathAbs, t.root);
  } catch (e: any) {
    throw new SettingsInstallError(`refusing to remove an unsafe path (${e?.message ?? e})`);
  }
  try {
    fs.unlinkSync(t.pathAbs);
  } catch {
    /* verified below */
  }
  if (safeLstat(t.pathAbs)) throw new SettingsInstallError(`could not remove: ${t.pathAbs}`);
}

interface Backup {
  key: TargetKey;
  present: boolean;
  fingerprint: string | null;
  mode: number | null;
}
interface SettingsJournal {
  attempt: string;
  kind: "install" | "uninstall";
  phase: "capturing" | "preparing" | "finalizing";
  outcome?: "committed" | "rolled_back";
  expected_header_fp: string; // header fingerprint (install: manifest commit binding; uninstall: recorded identity)
  expected_hook_fp: string; // baseCmd fingerprint
  /**
   * .claude directory ownership, intent-then-proof: "none" (pre-existing or not
   * applicable), "pending" (this attempt intends to create it — recorded before
   * the mkdir, which happens only once the journal has reached preparing), or
   * "created" (the mkdir ran — confirmed after the fact). Only "created"
   * authorizes removing the still-empty directory on rollback; "pending" proves
   * intent, not ownership, and never authorizes removal.
   */
  created_dir: "none" | "pending" | "created";
  backups: Backup[]; // exactly TARGET_KEYS once preparing/finalizing; may be partial while capturing
  // The exact outcome this attempt will produce per target, predeclared before the
  // effect: {fingerprint,mode} for a write, null for a removal. This — not mere
  // component presence — is what authorizes a whole-file restore of the prior
  // state: a target matching neither prior nor its predeclared outcome is an
  // unknown edit and stops rollback.
  written: Partial<Record<TargetKey, State | null>>;
}

const validMode = (m: unknown): m is number => Number.isInteger(m) && (m as number) >= 0 && (m as number) <= 0o777;

function validateBackupEntry(b: any): void {
  if (!TARGET_KEYS.includes(b?.key)) throw new SettingsInstallError("settings journal backup key invalid");
  if (typeof b.present !== "boolean") throw new SettingsInstallError("backup present flag invalid");
  if (b.present) {
    if (!SHA.test(b.fingerprint) || !validMode(b.mode)) throw new SettingsInstallError("present backup fingerprint/mode invalid");
  } else if (b.fingerprint !== null || b.mode !== null) {
    throw new SettingsInstallError("absent backup must carry null fingerprint/mode");
  }
}

function validateJournal(o: any): SettingsJournal {
  if (!o || typeof o !== "object") throw new SettingsInstallError("settings journal malformed");
  if (typeof o.attempt !== "string" || !o.attempt) throw new SettingsInstallError("settings journal attempt invalid");
  if (o.kind !== "install" && o.kind !== "uninstall") throw new SettingsInstallError("settings journal kind invalid");
  if (o.phase !== "capturing" && o.phase !== "preparing" && o.phase !== "finalizing") throw new SettingsInstallError("settings journal phase invalid");
  if (o.phase === "finalizing" && o.outcome !== "committed" && o.outcome !== "rolled_back") throw new SettingsInstallError("finalizing journal requires an outcome");
  if (o.phase !== "finalizing" && o.outcome !== undefined) throw new SettingsInstallError("outcome only valid when finalizing");
  if (!SHA.test(o.expected_header_fp) || !SHA.test(o.expected_hook_fp)) throw new SettingsInstallError("settings journal expected fingerprints malformed");
  if (o.created_dir !== "none" && o.created_dir !== "pending" && o.created_dir !== "created") throw new SettingsInstallError("settings journal created_dir invalid");
  if (!Array.isArray(o.backups)) throw new SettingsInstallError("settings journal backups malformed");
  const seen = new Set<string>();
  for (const b of o.backups) {
    validateBackupEntry(b);
    if (seen.has(b.key)) throw new SettingsInstallError("settings journal backups must be unique target keys");
    seen.add(b.key);
  }
  if (o.phase !== "capturing" && seen.size !== TARGET_KEYS.length) throw new SettingsInstallError("settings journal backups must be exactly the target set once mutation may have begun");
  if (!o.written || typeof o.written !== "object") throw new SettingsInstallError("settings journal written map invalid");
  for (const [k, v] of Object.entries<any>(o.written)) {
    if (!TARGET_KEYS.includes(k as TargetKey)) throw new SettingsInstallError("settings journal written key invalid");
    if (v !== null && (!v || !SHA.test(v.fingerprint) || !validMode(v.mode))) throw new SettingsInstallError("settings journal written entry invalid");
  }
  return o as SettingsJournal;
}
function readJournal(L: GmanLayout): SettingsJournal | null {
  const raw = readOwnedFileIfExists(journalPath(L), L.root, 0o600);
  if (raw == null) return null;
  let o: any;
  try {
    o = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new SettingsInstallError("settings journal is not valid JSON");
  }
  return validateJournal(o);
}
function writeJournal(L: GmanLayout, j: SettingsJournal): void {
  safeWriteFileAtomic(journalPath(L), JSON.stringify(j, null, 2) + "\n", { mode: 0o600, trustedRoot: L.root });
}
const backupOf = (j: SettingsJournal, key: TargetKey): Backup | undefined => j.backups.find((b) => b.key === key);
const priorState = (j: SettingsJournal, key: TargetKey): State | null => {
  const b = backupOf(j, key);
  return b && b.present ? { fingerprint: b.fingerprint!, mode: b.mode! } : null;
};

interface Snapshot {
  backups: Backup[];
  /** The exact validated bytes+mode each present target held at capture. Plans consume these. */
  contents: Partial<Record<TargetKey, { bytes: Buffer; mode: number }>>;
}
function captureBackups(L: GmanLayout, targets: Targets): Snapshot {
  const contents: Snapshot["contents"] = {};
  const backups = TARGET_KEYS.map((key) => {
    const raw = readContained(targets[key], key); // sensitive keys: 0600 gate before bytes are consumed
    if (raw) {
      contents[key] = raw;
      safeWriteFileAtomic(bakPath(L, key), raw.bytes, { mode: 0o600, trustedRoot: L.root });
      return { key, present: true, fingerprint: fpBytes(raw.bytes), mode: raw.mode };
    }
    removeVerified(bakPath(L, key));
    return { key, present: false, fingerprint: null, mode: null };
  });
  return { backups, contents };
}

/** The exact planned outcome a written-entry declares: a State, or null for removal. */
const plannedOutcomeHolds = (planned: State | null, cur: State | null): boolean => (planned === null ? cur === null : sameContent(cur, planned));

/** The attempt-bound O_EXCL ownership marker placed inside a directory this attempt mkdir'd. */
const dirMarkerPath = (j: SettingsJournal, targets: Targets): string => path.join(path.dirname(targets.local.pathAbs), `.gman-txn-${j.attempt}`);

/**
 * Remove the .claude dir this attempt provably created — only when the durable
 * attempt-bound marker (created O_EXCL inside the directory immediately after
 * Our mkdir succeeded) is present and the marker is the only remaining content.
 * A "created" journal claim without the marker (crafted, stale, or a lost mkdir
 * race) never authorizes removal: preserving a directory is safer than deleting
 * one we cannot prove we own.
 */
function removeCreatedDirIfEmpty(j: SettingsJournal, targets: Targets): void {
  if (j.kind !== "install" || j.created_dir !== "created") return;
  const dir = path.dirname(targets.local.pathAbs);
  const st = safeLstat(dir);
  if (!st || !st.isDirectory()) return;
  const marker = dirMarkerPath(j, targets);
  const mst = safeLstat(marker);
  if (!mst || !mst.isFile()) return; // no durable ownership proof → preserve
  try {
    const entries = fs.readdirSync(dir);
    if (entries.length !== 1 || entries[0] !== path.basename(marker)) return; // unexpected contents → preserve
    fs.unlinkSync(marker);
    fs.rmdirSync(dir);
  } catch {
    /* concurrently changed or already gone — leave it */
  }
}

/**
 * Verified removal of the attempt-bound marker on a terminal path (the dir
 * itself stays). Fail-closed: the journal is the only durable record that this
 * attempt owns the marker, so a marker that cannot be proven absent must throw
 * Before the caller clears the journal — otherwise the `.gman-txn-*` file would
 * be orphaned in the user's repo with no recovery authority left.
 */
function cleanupDirMarker(j: SettingsJournal, targets: Targets): void {
  if (j.kind !== "install") return;
  const marker = dirMarkerPath(j, targets);
  if (!safeLstat(marker)) return;
  try {
    fs.unlinkSync(marker);
  } catch {
    /* verified below */
  }
  if (safeLstat(marker)) throw new SettingsInstallError(`transaction marker could not be verifiably removed (journal retained): ${marker}`);
}

/** Classify each target for rollback (prior | this attempt's exact predeclared outcome | unknown drift), then restore. */
function restoreBackups(L: GmanLayout, j: SettingsJournal, targets: Targets): void {
  const plan: { key: TargetKey; action: "skip" | "restore" }[] = [];
  for (const key of TARGET_KEYS) {
    const cur = containedState(targets[key]);
    const prior = priorState(j, key);
    if (statesEqual(cur, prior)) {
      plan.push({ key, action: "skip" });
    } else if (sameContent(cur, prior)) {
      plan.push({ key, action: "restore" }); // prior content, mode-only drift → re-apply prior mode
    } else if (j.written[key] !== undefined && plannedOutcomeHolds(j.written[key]!, cur)) {
      plan.push({ key, action: "restore" }); // EXACTLY this attempt's predeclared outcome
    } else {
      throw new SettingsInstallError(`concurrent drift on '${key}'; refusing to overwrite an unknown edit — manual review (journal + backups retained)`);
    }
  }
  for (const { key, action } of plan) {
    if (action === "skip") continue;
    const b = backupOf(j, key)!;
    if (b.present) {
      let bytes: Buffer;
      try {
        const r = readOwnedRawIfExists(bakPath(L, key));
        if (!r) throw new Error("backup missing");
        if (r.mode !== 0o600) throw new Error(`backup mode ${r.mode.toString(8)}`);
        bytes = r.bytes;
      } catch (e: any) {
        throw new SettingsInstallError(`prior '${key}' backup unavailable; cannot restore — manual review (journal retained): ${e?.message ?? e}`);
      }
      if (fpBytes(bytes) !== b.fingerprint) throw new SettingsInstallError(`prior '${key}' backup failed its integrity check; manual review (journal retained)`);
      safeWriteFileAtomic(targets[key].pathAbs, bytes, { mode: b.mode!, trustedRoot: targets[key].root });
    } else {
      removeContained(targets[key]);
    }
  }
  removeCreatedDirIfEmpty(j, targets);
  cleanupDirMarker(j, targets); // if the dir was preserved, our scratch marker still leaves with us
}

function isPriorConsistent(j: SettingsJournal, targets: Targets): boolean {
  return TARGET_KEYS.every((key) => statesEqual(containedState(targets[key]), priorState(j, key)));
}
/** Install commit evidence: the manifest records this attempt's nonce + fingerprints. */
function isInstallCommitted(L: GmanLayout, j: SettingsJournal): boolean {
  const m = readManifest(L.manifestPath);
  return !!(m?.settings && m.settings.attempt === j.attempt && m.settings.header_fingerprint === j.expected_header_fp && m.settings.hook_command_fingerprint === j.expected_hook_fp);
}
/**
 * Uninstall commit evidence. The manifest relinquish is predeclared last and
 * applied last, so `written.manifest` present proves the complete outcome set was
 * recorded — a partial journal (e.g. only the header outcome) can never satisfy
 * this. The structurally-always-planned receiver/commit removals must be present
 * too, and every recorded outcome (including the manifest's) must hold on disk.
 */
function isUninstallApplied(j: SettingsJournal, targets: Targets): boolean {
  if (j.written.manifest === undefined || j.written.receiver === undefined || j.written.commit === undefined) return false;
  const entries = Object.entries(j.written) as [TargetKey, State | null][];
  return entries.every(([key, planned]) => plannedOutcomeHolds(planned, containedState(targets[key])));
}

function markFinalizing(L: GmanLayout, outcome: "committed" | "rolled_back"): void {
  const j = readJournal(L);
  if (j && j.phase !== "finalizing") writeJournal(L, { ...j, phase: "finalizing", outcome });
}
function finalizeCleanup(L: GmanLayout, __failTerminalFsync?: boolean): void {
  for (const key of TARGET_KEYS) removeVerified(bakPath(L, key)); // removes any orphaned/partial backup set too
  removeVerified(journalPath(L)); // journal cleared last
  if (__failTerminalFsync) throw new SettingsInstallError(`state directory fsync failed; settings-journal removal is not durable (simulated): ${L.stateDir}`);
  fsyncDirDurable(L.stateDir);
}

// ---- shared transaction tools: snapshot → pure plan → journal → CAS apply ----

interface Txn {
  snap: Snapshot;
  predeclare: (key: TargetKey, content: string | Buffer | null, mode: number | null) => void;
  applyPlanned: (key: TargetKey, content: string | Buffer, mode: number, opts?: { requireExistingMode?: number; extraGate?: () => void }) => void;
  applyRemoval: (key: TargetKey) => void;
  /** Record proof that this attempt's mkdir of .claude actually ran (intent → created). */
  confirmDirCreated: () => void;
}

function beginTxn(L: GmanLayout, targets: Targets, base: Omit<SettingsJournal, "phase" | "backups" | "written">, beforeApply?: (key: string) => void): Txn {
  // Authority first: the journal (with the attempt nonce) is written in a distinct
  // capturing phase before any secret-bearing backup exists.
  let j: SettingsJournal = { ...base, phase: "capturing", backups: [], written: {} };
  writeJournal(L, j);
  const snap = captureBackups(L, targets);
  j = { ...j, phase: "preparing", backups: snap.backups };
  writeJournal(L, j);
  const snapState = (key: TargetKey): State | null => (snap.contents[key] ? { fingerprint: fpBytes(snap.contents[key]!.bytes), mode: snap.contents[key]!.mode } : null);

  // Predeclare the exact outcome an effect will produce, before it runs. A crash
  // between this journal write and the effect leaves the target unchanged
  // (rollback skips it); a crash after leaves it exactly equal to the recorded
  // outcome (rollback restores prior). Nothing else is ever mistaken for our output.
  const predeclare = (key: TargetKey, content: string | Buffer | null, mode: number | null) => {
    const outcome = content === null ? null : { fingerprint: fpBytes(Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")), mode: mode! };
    j = { ...j, written: { ...j.written, [key]: outcome } };
    writeJournal(L, j);
  };
  // Apply a predeclared plan: write exactly those bytes, CAS-bound to the full
  // snapshot State (presence + fingerprint + mode) immediately before rename,
  // under the trusted-root walk. The executor can never produce a state that
  // differs from j.written.
  const casGate = (key: TargetKey) => {
    if (!statesEqual(containedState(targets[key]), snapState(key))) throw new SettingsInstallError(`'${key}' changed between plan and apply; refusing to overwrite a concurrent edit`);
  };
  const applyPlanned: Txn["applyPlanned"] = (key, content, mode, opts = {}) => {
    const b = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    beforeApply?.(key);
    safeWriteFileAtomic(targets[key].pathAbs, b, {
      mode,
      trustedRoot: targets[key].root,
      ...(opts.requireExistingMode !== undefined ? { requireExistingMode: opts.requireExistingMode } : {}),
      __beforeRename: () => {
        casGate(key);
        opts.extraGate?.();
      },
    });
  };
  const applyRemoval = (key: TargetKey) => {
    beforeApply?.(key);
    casGate(key); // full-State CAS immediately before the removal
    removeContained(targets[key]);
  };
  const confirmDirCreated = () => {
    j = { ...j, created_dir: "created" };
    writeJournal(L, j);
  };
  return { snap, predeclare, applyPlanned, applyRemoval, confirmDirCreated };
}

// ---- install ----

export interface SettingsInstallInput {
  L: GmanLayout;
  adapter: AgentAdapter;
  cwd: string;
  secret: string;
  /** The allocated receiver port. When set, the OTel endpoint/enablement keys and the receiver.json port target are written in the same transaction. */
  endpointPort?: number;
  __failBeforeManifest?: boolean;
  __failAfterEffect?: "exclude" | "local" | "shared";
  /** Test seam: runs immediately before a target's apply (simulate a plan→apply concurrent edit). */
  __beforeApply?: (key: string) => void;
  /** Test seam: force the terminal state-dir fsync to fail (durability-unknown path). */
  __failTerminalFsync?: boolean;
}
export interface SettingsInstallResult {
  settingsLocalPath: string;
  hookSettingsPath: string;
  headerFingerprint: string;
  hookCommandFingerprint: string;
  hooksAdded: number;
  excludeAdded: boolean;
}

/**
 * Any existing journal — readable or corrupt — is retained recovery authority
 * and must classify as recovery-required, never as a compensation-safe preflight
 * failure (compensation would delete the state dir holding that very journal).
 * Checked first, before any other read that could fail as preflight.
 */
function assertNoExistingJournal(L: GmanLayout): void {
  let j: SettingsJournal | null;
  try {
    j = readJournal(L);
  } catch (e) {
    throw new SettingsRecoveryRequiredError(`the settings journal is present but unreadable/corrupt and must be reviewed (retained): ${e instanceof Error ? e.message : e}`);
  }
  if (j) throw new SettingsRecoveryRequiredError("an unfinished settings transaction exists; run recoverSettingsInstall first");
}

export function installSettings(input: SettingsInstallInput): SettingsInstallResult {
  const { L, adapter, cwd, secret } = input;

  // Journal presence/corruption first — always recovery-required, never preflight.
  assertNoExistingJournal(L);

  // ---- preflight: no transaction authority yet, nothing journaled or mutated.
  // A failure here is typed SettingsPreflightError so composition may compensate.
  let m: Manifest;
  let targets: Targets;
  let r: ReturnType<typeof resolveMainCheckoutSettings>;
  let claudeDir: string;
  let createdDir: boolean;
  let stable: string;
  try {
    const m0 = readManifest(L.manifestPath);
    if (!m0) throw new SettingsInstallError("no manifest present; install the managed runtime first");
    m = m0;
    targets = canonicalTargets(L, cwd);
    r = resolveMainCheckoutSettings(cwd);
    currentLauncher(L);
    stable = stableLauncherPath(L);
    if (isTracked(r.settingsLocalPath, r.mainWorktreeRoot)) throw new SettingsInstallError("refusing: the local settings file is Git-tracked");
    // Validate an existing .claude dir up front (no mutation); an absent one is
    // created only after transaction authority exists, and recorded in the journal.
    claudeDir = path.dirname(r.settingsLocalPath);
    createdDir = safeLstat(claudeDir) == null;
    if (!createdDir) ensureSafeDir(claudeDir, r.mainWorktreeRoot, 0o700);
    // Foreign-OTel preflight: OTel keys we did not write belong to the user's
    // exporter — refuse rather than overwrite (fan-out is not implemented).
    const priorLocalRaw = readContained(targets.local, "local");
    const ownedKeys = new Set([...Object.keys(m.settings?.otel_keys ?? {}), "OTEL_EXPORTER_OTLP_HEADERS"]);
    const foreign = foreignOtelKeys(priorLocalRaw ? priorLocalRaw.bytes.toString("utf8") : null, ownedKeys);
    if (foreign.length) throw new SettingsInstallError(`an existing OTel exporter is configured (${foreign.join(", ")}) and is not GMAN-owned; refusing to overwrite it`);
  } catch (e) {
    if (e instanceof SettingsRecoveryRequiredError) throw e;
    throw new SettingsPreflightError(`settings install preflight failed (nothing was changed): ${e instanceof Error ? e.message : e}`);
  }

  const attempt = randomBytes(8).toString("hex");
  const baseCmd = shellJoin(adapter.hookInvocation(stable));
  const hookCommandFingerprint = fingerprint(baseCmd);
  const excludeEntry = adapter.settingsRelPath();
  const commandFor = (event: string) => `${baseCmd} ${shellQuote(event)}`;

  const txn = beginTxn(L, targets, { attempt, kind: "install", expected_header_fp: headerFingerprintFor(secret), expected_hook_fp: hookCommandFingerprint, created_dir: createdDir ? "pending" : "none" }, input.__beforeApply);
  const { snap, predeclare, applyPlanned } = txn;

  let result: SettingsInstallResult;
  try {
    // Pure plans over the contained snapshot — the single validated read.
    const plan = placementPlan(snap.contents.local ? snap.contents.local.bytes.toString("utf8") : null, secret, r.settingsLocalPath, input.endpointPort);
    const hookPlan = planClaudeHooks(snap.contents.shared ?? null, commandFor);

    // The .claude dir this attempt creates — intent was journaled ("pending").
    // Ownership is proven by the mkdir itself (EEXIST → someone else won the
    // race and the dir is not ours) plus an attempt-bound O_EXCL marker placed
    // inside it; only then is "created" confirmed. A lost race just validates
    // the existing dir and leaves ownership at "pending" intent.
    if (createdDir) {
      let weCreated = false;
      try {
        fs.mkdirSync(claudeDir, 0o700);
        weCreated = true;
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
      }
      if (weCreated) {
        const fd = fs.openSync(path.join(claudeDir, `.gman-txn-${attempt}`), fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
        fs.closeSync(fd);
        txn.confirmDirCreated();
      } else {
        ensureSafeDir(claudeDir, r.mainWorktreeRoot, 0o700); // validate what the race winner made
      }
    }

    let excludeRecord: Manifest["exclude"] | undefined;
    if (!isIgnored(r.settingsLocalPath, r.mainWorktreeRoot)) {
      const exPlan = planLocalExclude(snap.contents.exclude ? snap.contents.exclude.bytes.toString("utf8") : null, excludeEntry);
      if (exPlan.added) {
        predeclare("exclude", exPlan.content, exPlan.mode);
        applyPlanned("exclude", exPlan.content, exPlan.mode);
      }
      if (input.__failAfterEffect === "exclude") throw new Error("injected failure after the exclude effect");
      excludeRecord = { exclude_path: r.excludePath, content_fingerprint: exPlan.contentFingerprint };
    }
    assertUntrackedAndIgnored(r.settingsLocalPath, r.mainWorktreeRoot); // pre-gate (ignored via the exclude we just applied)
    predeclare("local", plan.localContent, 0o600);
    predeclare("receiver", plan.receiverContent, 0o600);
    predeclare("commit", plan.commitContent, 0o600);
    // Receiver first, so the header never points at a secret the receiver can't reconstruct.
    applyPlanned("receiver", plan.receiverContent, 0o600);
    applyPlanned("local", plan.localContent, 0o600, { requireExistingMode: 0o600, extraGate: () => assertUntrackedAndIgnored(r.settingsLocalPath, r.mainWorktreeRoot) });
    applyPlanned("commit", plan.commitContent, 0o600);
    if (input.endpointPort !== undefined) {
      // The port target changes in the same transaction as the endpoint it names.
      const portContent = receiverPortContent(input.endpointPort);
      predeclare("port", portContent, 0o600);
      applyPlanned("port", portContent, 0o600);
    }
    if (input.__failAfterEffect === "local") throw new Error("injected failure after the secret effect");
    if (hookPlan.added.length) {
      predeclare("shared", hookPlan.bytes, hookPlan.mode);
      applyPlanned("shared", hookPlan.bytes, hookPlan.mode);
    }
    if (input.__failAfterEffect === "shared") throw new Error("injected failure after the hook effect");
    if (input.__failBeforeManifest) throw new Error("injected failure before manifest commit");
    const headerFingerprint = headerFingerprintFor(secret);
    writeManifest(L.manifestPath, {
      ...m,
      settings: { settings_path: r.settingsLocalPath, header_fingerprint: headerFingerprint, hook_command_fingerprint: hookCommandFingerprint, attempt, otel_keys: plan.otelKeys },
      ...(excludeRecord ? { exclude: excludeRecord } : {}),
    });
    result = { settingsLocalPath: r.settingsLocalPath, hookSettingsPath: targets.shared.pathAbs, headerFingerprint, hookCommandFingerprint, hooksAdded: hookPlan.added.length, excludeAdded: !!excludeRecord };
  } catch (e) {
    // Rollback path. Only a rollback whose restore and terminal cleanup all
    // complete durably is typed rolled-back-cleanly; any failure inside it —
    // drift stop, missing backup, cleanup/fsync failure — is recovery-required.
    try {
      restoreBackups(L, readJournal(L)!, targets);
      markFinalizing(L, "rolled_back");
      finalizeCleanup(L, input.__failTerminalFsync);
    } catch (re) {
      throw new SettingsRecoveryRequiredError(`settings install failed AND its rollback did not complete cleanly (${re instanceof Error ? re.message : re}); original failure: ${e instanceof Error ? e.message : e}`);
    }
    throw new SettingsRolledBackError(`settings install failed and was rolled back: ${e instanceof Error ? e.message : e}`);
  }
  // Committed. A terminal-cleanup failure here (e.g. the mandatory state-dir
  // fsync) leaves durability unknown with the install already committed — that is
  // recovery-required, never a rollback and never grounds for compensation.
  try {
    cleanupDirMarker(readJournal(L)!, targets);
    markFinalizing(L, "committed");
    finalizeCleanup(L, input.__failTerminalFsync);
  } catch (fe) {
    throw new SettingsRecoveryRequiredError(`settings install COMMITTED but terminal cleanup durability is unknown (${fe instanceof Error ? fe.message : fe}); run recoverSettingsInstall`);
  }
  return result;
}

// ---- recovery (both kinds) ----

/**
 * True iff an unresolved settings transaction's durable authority is present —
 * a journal (even a corrupt one) or any fixed-name backup. While true, nothing
 * may remove the managed state directory: it holds the recovery evidence.
 */
export function hasUnresolvedSettingsTxn(L: GmanLayout): boolean {
  if (safeLstat(journalPath(L))) return true;
  return TARGET_KEYS.some((key) => safeLstat(bakPath(L, key)) != null);
}

export function recoverSettingsInstall(L: GmanLayout, cwd: string): "idle" | "committed" | "rolled_back" {
  const j = readJournal(L);
  if (!j) return "idle";
  const targets = canonicalTargets(L, cwd);

  if (j.phase === "capturing") {
    // No target mutation has begun; discard any partial backups + the journal.
    // Never touch the .claude dir here: the mkdir only runs once the journal has
    // reached preparing, so during capturing any directory present is not ours.
    finalizeCleanup(L);
    return "rolled_back";
  }

  const committed = j.kind === "install" ? () => isInstallCommitted(L, j) : () => isUninstallApplied(j, targets);

  if (j.phase === "finalizing") {
    if (j.outcome === "committed") {
      if (!committed()) throw new SettingsInstallError(`finalizing/committed but the ${j.kind} outcome does not hold; manual review (journal retained)`);
      cleanupDirMarker(j, targets);
      finalizeCleanup(L);
      return "committed";
    }
    if (!isPriorConsistent(j, targets)) restoreBackups(L, j, targets);
    if (!isPriorConsistent(j, targets)) throw new SettingsInstallError("finalizing/rolled_back could not be reconciled to the prior state; manual review (journal retained)");
    removeCreatedDirIfEmpty(j, targets);
    cleanupDirMarker(j, targets);
    finalizeCleanup(L);
    return "rolled_back";
  }

  // preparing
  if (committed()) {
    cleanupDirMarker(j, targets);
    markFinalizing(L, "committed");
    finalizeCleanup(L);
    return "committed";
  }
  restoreBackups(L, j, targets);
  markFinalizing(L, "rolled_back");
  finalizeCleanup(L);
  return "rolled_back";
}

// ---- uninstall ----

export interface SettingsUninstallInput {
  L: GmanLayout;
  adapter: AgentAdapter;
  cwd: string;
  __failAfterEffect?: "local" | "shared" | "exclude" | "receiver";
  /** Test seam: runs immediately before a target's apply (simulate a plan→apply concurrent edit). */
  __beforeApply?: (key: string) => void;
}
export interface SettingsUninstallResult {
  headerRemoved: boolean;
  headerPreserved: boolean;
  hooksRemoved: number;
  hooksPreserved: boolean;
  excludeRemoved: boolean;
  excludePreserved: boolean;
  otelKeysRemoved: number;
  otelKeysPreserved: number;
}

export function uninstallSettings(input: SettingsUninstallInput): SettingsUninstallResult {
  const { L, adapter, cwd } = input;
  assertNoExistingJournal(L); // First: an existing journal (even corrupt) is recovery-required
  const m = readManifest(L.manifestPath);
  const report: SettingsUninstallResult = { headerRemoved: false, headerPreserved: false, hooksRemoved: 0, hooksPreserved: false, excludeRemoved: false, excludePreserved: false, otelKeysRemoved: 0, otelKeysPreserved: 0 };
  if (!m?.settings) return report;
  const s = m.settings;

  // Preflight every identity before any mutation: a mismatch aborts with the
  // enrollment fully intact — never after a partial removal.
  const r = resolveMainCheckoutSettings(cwd);
  const targets = canonicalTargets(L, cwd);
  if (path.resolve(s.settings_path) !== path.resolve(r.settingsLocalPath)) {
    throw new SettingsInstallError("recorded settings path does not match the canonical main-checkout path; refusing to act on it");
  }
  if (m.exclude && path.resolve(m.exclude.exclude_path) !== path.resolve(r.excludePath)) {
    throw new SettingsInstallError("recorded exclude path does not match the canonical info/exclude path; refusing");
  }
  const baseCmd = shellJoin(adapter.hookInvocation(stableLauncherPath(L)));

  const txn = beginTxn(L, targets, { attempt: randomBytes(8).toString("hex"), kind: "uninstall", expected_header_fp: s.header_fingerprint, expected_hook_fp: s.hook_command_fingerprint, created_dir: "none" }, input.__beforeApply);
  const { snap, predeclare, applyPlanned, applyRemoval } = txn;

  try {
    // Pure plans over the contained snapshot; every plan is computed before the
    // first mutation, so a malformed shared file or unowned state aborts cleanly.
    // Per-key OTel ownership: each recorded key is removed iff its current value
    // fingerprint matches; a user-changed value is preserved independently.
    const ownedKeyFps = s.otel_keys ?? { OTEL_EXPORTER_OTLP_HEADERS: s.header_fingerprint };
    const blockPlan = planRemoveOtelBlock(snap.contents.local ? snap.contents.local.bytes.toString("utf8") : null, ownedKeyFps);
    const hooksOwned = fingerprint(baseCmd) === s.hook_command_fingerprint;
    const hookPlan = hooksOwned ? planRemoveClaudeHooks(snap.contents.shared ?? null, perEventCommands(baseCmd)) : null;
    const exPlan = m.exclude ? planRemoveLocalExclude(snap.contents.exclude ? snap.contents.exclude.bytes.toString("utf8") : null, adapter.settingsRelPath(), m.exclude.content_fingerprint) : null;
    const { settings: _s, exclude: _e, ...rest } = m;
    const manifestContent = JSON.stringify(rest, null, 2) + "\n";

    if (blockPlan.content !== null) {
      predeclare("local", blockPlan.content, 0o600);
      applyPlanned("local", blockPlan.content, 0o600, { requireExistingMode: 0o600 });
    }
    report.headerRemoved = blockPlan.removed.includes("OTEL_EXPORTER_OTLP_HEADERS");
    report.headerPreserved = !report.headerRemoved;
    report.otelKeysRemoved = blockPlan.removed.length;
    report.otelKeysPreserved = blockPlan.preserved.length;
    if (input.__failAfterEffect === "local") throw new Error("injected failure after the header removal");
    if (hookPlan && hookPlan.removed > 0) {
      predeclare("shared", hookPlan.bytes, hookPlan.mode);
      applyPlanned("shared", hookPlan.bytes, hookPlan.mode);
      report.hooksRemoved = hookPlan.removed;
    } else if (!hooksOwned) {
      report.hooksPreserved = true;
    }
    if (input.__failAfterEffect === "shared") throw new Error("injected failure after the hook removal");
    if (exPlan) {
      if (exPlan.owned) {
        predeclare("exclude", exPlan.content!, 0o644);
        applyPlanned("exclude", exPlan.content!, 0o644);
        report.excludeRemoved = true;
      } else {
        report.excludePreserved = true;
      }
    }
    if (input.__failAfterEffect === "exclude") throw new Error("injected failure after the exclude removal");
    // The loopback secret state leaves with the enrollment.
    predeclare("receiver", null, null);
    applyRemoval("receiver");
    if (input.__failAfterEffect === "receiver") throw new Error("injected failure after the receiver removal");
    predeclare("commit", null, null);
    applyRemoval("commit");
    predeclare("port", null, null);
    applyRemoval("port");
    // Manifest relinquish last — the uninstall's commit point.
    predeclare("manifest", manifestContent, 0o600);
    applyPlanned("manifest", manifestContent, 0o600);
  } catch (e) {
    try {
      restoreBackups(L, readJournal(L)!, targets);
      markFinalizing(L, "rolled_back");
      finalizeCleanup(L);
    } catch (re) {
      throw new SettingsRecoveryRequiredError(`settings uninstall failed AND its rollback did not complete cleanly (${re instanceof Error ? re.message : re}); original failure: ${e instanceof Error ? e.message : e}`);
    }
    throw new SettingsRolledBackError(`settings uninstall failed and was rolled back: ${e instanceof Error ? e.message : e}`);
  }
  // Committed — terminal-cleanup failures are durability-unknown, never rollback.
  try {
    markFinalizing(L, "committed");
    finalizeCleanup(L);
  } catch (fe) {
    throw new SettingsRecoveryRequiredError(`settings uninstall COMMITTED but terminal cleanup durability is unknown (${fe instanceof Error ? fe.message : fe}); run recoverSettingsInstall`);
  }
  return report;
}

// ---- helpers ----
function removeVerified(p: string): void {
  try {
    if (safeLstat(p)) fs.unlinkSync(p);
  } catch {
    /* verified below */
  }
  if (safeLstat(p)) throw new SettingsInstallError(`could not remove: ${p}`);
}
function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}
function fsyncDirDurable(dir: string): void {
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch {
    throw new SettingsInstallError(`could not open ${dir} to fsync after clearing the settings journal`);
  }
  try {
    fs.fsyncSync(fd);
  } catch {
    throw new SettingsInstallError(`state directory fsync failed; settings-journal removal is not durable: ${dir}`);
  } finally {
    fs.closeSync(fd);
  }
}
