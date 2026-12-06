// OTLP secret placement as a resumable, durable-file-
// driven transaction. Governing rule: after any interruption, the authoritative
// state is determined solely from durable files (a phase journal + backups),
// never from an assumed last completed call.
//
// Order (receiver-first, so Claude never points at a secret the receiver can't
// reconstruct): stage prior state → write receiver secret → write Claude header
// → re-check tracked/ignored/path → write commit marker → clean up.
// On validation failure the prior user settings and prior receiver secret are
// restored together. No plaintext secret appears in journals, markers, manifests,
// or errors.
//
// Durable-file trust: every recovery file we read back — journal, backups,
// receiver state — is opened no-follow and validated (regular file, current-user
// owner, mode 0600) before its bytes are trusted; the journal is additionally
// schema-checked (phase enum, boolean presence flags, sha256 fingerprint shape).
// The journal never stores mutable path authority: all operation paths are
// re-derived from `gmanHome` + the resolved main checkout, so a corrupt or stale
// journal can never redirect a read or a rollback. Cleanup is verified: a
// secret-bearing artifact that fails to disappear surfaces a typed
// PlacementCleanupError instead of a silently-swallowed unlink.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { safeWriteFileAtomic, ensureSafeDir, assertSafeTarget } from "./atomic-write.ts";
import { resolveMainCheckoutSettings } from "./resolve-settings-path.ts";
import { assertUntrackedAndIgnored } from "./preflight.ts";

const HEADER_KEY = "OTEL_EXPORTER_OTLP_HEADERS";
const headerValue = (secret: string) => `x-gman-local-secret=${secret}`;
export const fingerprint = (value: string): string => "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
/** The fingerprint the placed header will have — deterministic, computable before placement. */
export const headerFingerprintFor = (secret: string): string => fingerprint(headerValue(secret));

// Byte-EXACT content builders. These are the single source of truth for what each
// durable file contains, so a caller can predeclare the exact post-write bytes
// (and thus fingerprint) of a placement before it runs and recover against them.
export const receiverContent = (secret: string): string => JSON.stringify({ header_key: HEADER_KEY, secret }, null, 2) + "\n";
export const commitContent = (settingsPath: string, settingsFingerprint: string): string => JSON.stringify({ settings_path: settingsPath, settings_fingerprint: settingsFingerprint }, null, 2) + "\n";

/**
 * The complete GMAN-owned OTel env block for the local settings file. The
 * non-secret enablement/endpoint keys ride with the header; ownership of every
 * key is recorded per-key in the manifest (fingerprint of each value). The key
 * set and values mirror the approved gman-hooks installer exactly; metrics stay
 * disabled because the loopback receiver serves only /v1/logs + /v1/traces.
 */
export function otelEnvBlock(secret: string, endpointPort?: number): Record<string, string> {
  const block: Record<string, string> = { [HEADER_KEY]: headerValue(secret) };
  if (endpointPort !== undefined) {
    block.CLAUDE_CODE_ENABLE_TELEMETRY = "1";
    block.OTEL_METRICS_EXPORTER = "none";
    block.OTEL_LOGS_EXPORTER = "otlp";
    block.OTEL_EXPORTER_OTLP_PROTOCOL = "http/json";
    block.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${endpointPort}`;
  }
  return block;
}

/** Per-key ownership fingerprints for the manifest (sha256 of each value; no plaintext secrets — the header value is secret-bearing so only its fingerprint is stored). */
export function otelKeyFingerprints(block: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(block).map(([k, v]) => [k, fingerprint(v)]));
}

/** Merge the full GMAN env block over prior settings content (pure; preserves unrelated keys). */
export function mergeLocalEnv(priorSettings: string | null, secret: string, endpointPort?: number): string {
  let doc: any = {};
  if (priorSettings != null) {
    doc = JSON.parse(priorSettings);
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new Error("unexpected settings.local.json shape");
  }
  doc.env = doc.env && typeof doc.env === "object" && !Array.isArray(doc.env) ? doc.env : {};
  for (const [k, v] of Object.entries(otelEnvBlock(secret, endpointPort))) doc.env[k] = v;
  return JSON.stringify(doc, null, 2) + "\n";
}

/** OTel-related keys present in prior content that are not covered by recorded ownership (a foreign exporter). */
export function foreignOtelKeys(priorContent: string | null, ownedKeys: Set<string>): string[] {
  if (priorContent == null) return [];
  let doc: any;
  try {
    doc = JSON.parse(priorContent);
  } catch {
    return [];
  }
  const env = doc?.env;
  if (!env || typeof env !== "object") return [];
  return Object.keys(env).filter((k) => (k.startsWith("OTEL_") || k === "CLAUDE_CODE_ENABLE_TELEMETRY") && !ownedKeys.has(k));
}

export interface PlacementPlan {
  localContent: string;
  receiverContent: string;
  commitContent: string;
  /** Per-key ownership fingerprints of the complete written OTel block. */
  otelKeys: Record<string, string>;
}
/** The exact bytes this placement will write to local settings, receiver, and commit marker. */
export function placementPlan(priorLocal: string | null, secret: string, settingsPath: string, endpointPort?: number): PlacementPlan {
  const block = otelEnvBlock(secret, endpointPort);
  return {
    localContent: mergeLocalEnv(priorLocal, secret, endpointPort),
    receiverContent: receiverContent(secret),
    commitContent: commitContent(settingsPath, headerFingerprintFor(secret)),
    otelKeys: otelKeyFingerprints(block),
  };
}

/**
 * Pure plan: per-key removal of the GMAN OTel block from `priorContent`. A key is
 * removed iff its current value fingerprint matches the recorded ownership; a
 * user-changed value is preserved and reported — independently of the header.
 */
export function planRemoveOtelBlock(priorContent: string | null, ownedKeyFps: Record<string, string>): { removed: string[]; preserved: string[]; content: string | null } {
  if (priorContent == null) return { removed: [], preserved: [], content: null };
  let doc: any;
  try {
    doc = JSON.parse(priorContent);
  } catch {
    return { removed: [], preserved: Object.keys(ownedKeyFps), content: null }; // malformed → never ours; preserve
  }
  const env = doc?.env;
  if (!env || typeof env !== "object") return { removed: [], preserved: [], content: null };
  const removed: string[] = [];
  const preserved: string[] = [];
  for (const [key, ownedFp] of Object.entries(ownedKeyFps)) {
    const cur = env[key];
    if (typeof cur !== "string") continue; // already gone
    if (fingerprint(cur) === ownedFp) {
      delete env[key];
      removed.push(key);
    } else {
      preserved.push(key); // user-changed value: not ours to remove
    }
  }
  if (Object.keys(env).length === 0) delete doc.env;
  return { removed, preserved, content: removed.length ? JSON.stringify(doc, null, 2) + "\n" : null };
}

export type Phase = "staged" | "receiver_written" | "header_written" | "validated" | "committed" | "rolling_back";
const PHASES: readonly Phase[] = ["staged", "receiver_written", "header_written", "validated", "committed", "rolling_back"];

export class PlacementInterrupted extends Error {
  constructor(readonly at: Phase) {
    super(`placement interrupted after phase '${at}' (simulated)`);
    this.name = "PlacementInterrupted";
  }
}
/** A durable recovery file is unsafe, corrupt, or inconsistent; artifacts are retained for manual review. */
export class PlacementRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlacementRecoveryError";
  }
}
/** State converged, but a secret-bearing artifact could not be verifiably removed. */
export class PlacementCleanupError extends Error {
  constructor(message: string, readonly retained: string) {
    super(message);
    this.name = "PlacementCleanupError";
  }
}

interface Journal {
  phase: Phase;
  prior_settings_present: boolean;
  prior_receiver_present: boolean;
  new_settings_fingerprint?: string; // fingerprint only, never the secret
}

export interface PlaceResult {
  settingsLocalPath: string;
  settingsFingerprint: string;
  secretStatePath: string;
}

interface Paths {
  root: string;
  settingsPath: string;
  stateDir: string;
  receiverPath: string;
  journalPath: string;
  commitPath: string;
  settingsBak: string;
  receiverBak: string;
}

function paths(gmanHome: string, cwd?: string): Paths {
  if (!path.isAbsolute(gmanHome)) throw new Error("gmanHome must be absolute");
  const r = resolveMainCheckoutSettings(cwd ?? process.cwd());
  const stateDir = path.join(gmanHome, "state");
  return {
    root: r.mainWorktreeRoot,
    settingsPath: r.settingsLocalPath,
    stateDir,
    receiverPath: path.join(stateDir, "otlp-secret.json"),
    journalPath: path.join(stateDir, "placement-journal.json"),
    commitPath: path.join(stateDir, "placement-commit.json"),
    settingsBak: path.join(stateDir, ".placement-settings.bak"),
    receiverBak: path.join(stateDir, ".placement-receiver.bak"),
  };
}

// Injectable uid seam for deterministic wrong-owner tests where CI cannot chown.
let _getuid: () => number = () => (typeof process.getuid === "function" ? process.getuid() : -1);
export function __setGetuidForTest(fn: (() => number) | null): void {
  _getuid = fn ?? (() => (typeof process.getuid === "function" ? process.getuid() : -1));
}

function lstatSafe(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Read one of our durable artifacts with no-follow + regular/owner/mode
 * validation. Any inconsistency is a typed recovery error, never a silent
 * fallback to unvalidated bytes.
 */
function readSecureFile(p: string, expectMode = 0o600): string {
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    if (e && e.code === "ELOOP") throw new PlacementRecoveryError(`refusing symlinked recovery file: ${p}`);
    throw new PlacementRecoveryError(`recovery file could not be opened (${e?.code ?? "?"}): ${p}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new PlacementRecoveryError(`recovery file is not a regular file: ${p}`);
    const uid = _getuid();
    if (uid >= 0 && st.uid !== uid) throw new PlacementRecoveryError(`recovery file not owned by current user: ${p}`);
    if ((st.mode & 0o777) !== expectMode) {
      throw new PlacementRecoveryError(`recovery file has unexpected mode ${(st.mode & 0o777).toString(8)} (want ${expectMode.toString(8)}): ${p}`);
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** Delete `p` and prove its absence; a surviving artifact is a typed cleanup error. */
function removeVerified(p: string): void {
  try {
    if (lstatSafe(p)) fs.unlinkSync(p);
  } catch {
    /* fall through to the absence check */
  }
  if (lstatSafe(p)) throw new PlacementCleanupError(`durable artifact could not be removed`, p);
}

function writeJournal(P: Paths, j: Journal): void {
  safeWriteFileAtomic(P.journalPath, JSON.stringify(j, null, 2) + "\n", { mode: 0o600 });
}

function validateJournal(o: any): Journal {
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new PlacementRecoveryError("journal schema invalid (not an object)");
  if (!PHASES.includes(o.phase)) throw new PlacementRecoveryError(`journal has an invalid phase: ${String(o.phase)}`);
  if (typeof o.prior_settings_present !== "boolean" || typeof o.prior_receiver_present !== "boolean") {
    throw new PlacementRecoveryError("journal presence flags are not booleans");
  }
  if (o.new_settings_fingerprint !== undefined && !/^sha256:[0-9a-f]{64}$/.test(o.new_settings_fingerprint)) {
    throw new PlacementRecoveryError("journal fingerprint is malformed");
  }
  return {
    phase: o.phase,
    prior_settings_present: o.prior_settings_present,
    prior_receiver_present: o.prior_receiver_present,
    new_settings_fingerprint: o.new_settings_fingerprint,
  };
}

/** Read + fully validate the journal (safety + schema). Absent → null. */
function readJournal(P: Paths): Journal | null {
  if (!lstatSafe(P.journalPath)) return null;
  const raw = readSecureFile(P.journalPath, 0o600);
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new PlacementRecoveryError("journal is not valid JSON");
  }
  return validateJournal(obj);
}

export function mergeHeader(priorSettings: string | null, hv: string): string {
  let doc: any = {};
  if (priorSettings != null) {
    doc = JSON.parse(priorSettings);
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new Error("unexpected settings.local.json shape");
  }
  doc.env = doc.env && typeof doc.env === "object" && !Array.isArray(doc.env) ? doc.env : {};
  doc.env[HEADER_KEY] = hv;
  return JSON.stringify(doc, null, 2) + "\n";
}

/**
 * Restore prior user settings and prior receiver secret together, then verifiably
 * remove the secret-bearing scratch. All paths are the freshly-derived operation
 * paths; the journal supplies only presence flags. The journal is removed last so
 * an interrupted cleanup replays idempotently.
 */
function doRollback(P: Paths, j: Journal, opts: { __failDuringRollback?: "settings" | "receiver" } = {}): void {
  // settings
  if (j.prior_settings_present) {
    safeWriteFileAtomic(P.settingsPath, readSecureFile(P.settingsBak, 0o600), { mode: 0o600, requireExistingMode: 0o600 });
  } else {
    removeVerified(P.settingsPath); // roll back to absent — proven, not best-effort
  }
  if (opts.__failDuringRollback === "settings") throw new PlacementInterrupted("rolling_back");
  // receiver
  if (j.prior_receiver_present) {
    safeWriteFileAtomic(P.receiverPath, readSecureFile(P.receiverBak, 0o600), { mode: 0o600 });
  } else {
    removeVerified(P.receiverPath);
  }
  if (opts.__failDuringRollback === "receiver") throw new PlacementInterrupted("rolling_back");
  // clear transaction state (secret-bearing scratch proven gone; journal last)
  removeVerified(P.settingsBak);
  removeVerified(P.receiverBak);
  removeVerified(P.journalPath);
}

function finishCleanup(P: Paths): void {
  removeVerified(P.settingsBak);
  removeVerified(P.receiverBak);
  removeVerified(P.journalPath);
}

/**
 * A new placement must begin from a clean idle state. An unresolved journal or a
 * leftover fixed-name backup means a prior transaction is mid-flight or crashed;
 * recover it first rather than overwriting recovery artifacts. The persistent
 * commit marker is not a transaction artifact and does not block a fresh run.
 */
function assertCleanIdle(P: Paths): void {
  const j = readJournal(P); // throws PlacementRecoveryError if corrupt/unsafe
  if (j) throw new PlacementRecoveryError(`an unresolved placement transaction exists (phase '${j.phase}'); run recoverPlacement first`);
  for (const p of [P.settingsBak, P.receiverBak]) {
    if (lstatSafe(p)) throw new PlacementRecoveryError(`an unresolved placement backup is present (${path.basename(p)}); run recoverPlacement first`);
  }
}

export interface PlaceOptions {
  gmanHome: string;
  secret: string;
  cwd?: string;
  // test-only fault-injection seams
  __stopAfter?: Phase;
  __failPostCheck?: boolean;
  __failDuringRollback?: "settings" | "receiver";
}

/** Run the placement transaction to completion (or throw at an injected boundary). */
export function placeOtlpSecret(o: PlaceOptions): PlaceResult {
  const P = paths(o.gmanHome, o.cwd);
  ensureSafeDir(path.dirname(P.settingsPath), P.root, 0o700);
  ensureSafeDir(P.stateDir, o.gmanHome, 0o700);
  assertCleanIdle(P); // never overwrite unresolved recovery artifacts
  assertUntrackedAndIgnored(P.settingsPath, P.root); // pre-gate
  const hv = headerValue(o.secret);
  const fpv = fingerprint(hv);

  // Phase: stage prior state durably. Validate the settings file no-follow before
  // consuming a single byte (a symlink / non-regular / wrong-owner / wrong-mode
  // secret-bearing file is rejected up front, never read).
  const priorSettings = lstatSafe(P.settingsPath) ? readSecureFile(P.settingsPath, 0o600) : null;
  const priorReceiver = lstatSafe(P.receiverPath) ? readSecureFile(P.receiverPath, 0o600) : null;
  if (priorSettings != null) safeWriteFileAtomic(P.settingsBak, priorSettings, { mode: 0o600 });
  if (priorReceiver != null) safeWriteFileAtomic(P.receiverBak, priorReceiver, { mode: 0o600 });
  const j: Journal = {
    phase: "staged",
    prior_settings_present: priorSettings != null,
    prior_receiver_present: priorReceiver != null,
    new_settings_fingerprint: fpv,
  };
  writeJournal(P, j);
  if (o.__stopAfter === "staged") throw new PlacementInterrupted("staged"); // boundary 1

  // Phase: receiver secret first (durable before use).
  safeWriteFileAtomic(P.receiverPath, receiverContent(o.secret), { mode: 0o600 });
  writeJournal(P, { ...j, phase: "receiver_written" });
  if (o.__stopAfter === "receiver_written") throw new PlacementInterrupted("receiver_written"); // boundary 2

  // Phase: Claude header (atomic, TOCTOU recheck immediately before rename).
  safeWriteFileAtomic(P.settingsPath, mergeHeader(priorSettings, hv), {
    mode: 0o600,
    requireExistingMode: 0o600, // enforce the locked secret-file mode on overwrite
    __beforeRename: () => assertUntrackedAndIgnored(P.settingsPath, P.root),
  });
  writeJournal(P, { ...j, phase: "header_written" });
  if (o.__stopAfter === "header_written") throw new PlacementInterrupted("header_written"); // boundary 3

  // Phase: post-write validation; on failure roll back both, together.
  try {
    assertUntrackedAndIgnored(P.settingsPath, P.root);
    assertSafeTarget(P.settingsPath, { requireExistingMode: 0o600 });
    if (o.__failPostCheck) throw new Error("post-write validation failed (simulated)");
  } catch (e) {
    writeJournal(P, { ...j, phase: "rolling_back" });
    doRollback(P, j, { __failDuringRollback: o.__failDuringRollback }); // boundary 4 if injected
    throw e;
  }
  writeJournal(P, { ...j, phase: "validated" });
  if (o.__stopAfter === "validated") throw new PlacementInterrupted("validated"); // boundary 5

  // Phase: commit marker (fingerprint only, no secret) then finalize.
  safeWriteFileAtomic(P.commitPath, commitContent(P.settingsPath, fpv), { mode: 0o600 });
  writeJournal(P, { ...j, phase: "committed" });
  if (o.__stopAfter === "committed") throw new PlacementInterrupted("committed"); // boundary 6
  finishCleanup(P);

  return { settingsLocalPath: P.settingsPath, settingsFingerprint: fpv, secretStatePath: P.receiverPath };
}

/** Converge to a consistent state from durable files after any interruption. */
export function recoverPlacement(gmanHome: string, cwd?: string): "idle" | "committed" | "rolled_forward" | "rolled_back" {
  const P = paths(gmanHome, cwd);
  const j = readJournal(P); // validates safety + schema; throws on corruption
  if (!j) return "idle";

  const commit = () => {
    safeWriteFileAtomic(P.commitPath, commitContent(P.settingsPath, j.new_settings_fingerprint!), { mode: 0o600 });
    writeJournal(P, { ...j, phase: "committed" });
    finishCleanup(P);
  };
  const validateThen = () => {
    try {
      assertUntrackedAndIgnored(P.settingsPath, P.root);
      assertSafeTarget(P.settingsPath, { requireExistingMode: 0o600 });
    } catch {
      writeJournal(P, { ...j, phase: "rolling_back" });
      doRollback(P, j);
      return "rolled_back" as const;
    }
    commit();
    return "rolled_forward" as const;
  };

  switch (j.phase) {
    case "committed":
      finishCleanup(P);
      return "committed";
    case "rolling_back":
      doRollback(P, j);
      return "rolled_back";
    case "staged":
      // receiver secret was never made durable → cannot roll forward; restore prior.
      doRollback(P, j);
      return "rolled_back";
    case "receiver_written": {
      // secret is durable in receiverPath — rebuild header from validated durable files.
      const receiverRaw = readSecureFile(P.receiverPath, 0o600);
      let secret: unknown;
      try {
        secret = JSON.parse(receiverRaw)?.secret;
      } catch {
        throw new PlacementRecoveryError("receiver state is not valid JSON");
      }
      if (typeof secret !== "string" || secret.length === 0) throw new PlacementRecoveryError("receiver state is missing its secret");
      const prior = j.prior_settings_present ? readSecureFile(P.settingsBak, 0o600) : null;
      safeWriteFileAtomic(P.settingsPath, mergeHeader(prior, headerValue(secret)), { mode: 0o600, requireExistingMode: 0o600, __beforeRename: () => assertUntrackedAndIgnored(P.settingsPath, P.root) });
      writeJournal(P, { ...j, phase: "header_written" });
      return validateThen();
    }
    case "header_written":
    case "validated":
      return validateThen();
  }
}

/** True iff the installed header is still ours and unchanged (fingerprint match). */
export function ownsInstalledHeader(settingsPath: string, expectedFingerprint: string): boolean {
  // Read through the no-follow validated reader: a symlinked / wrong-owner /
  // wrong-mode path yields false without trusting any bytes.
  let doc: any;
  try {
    doc = JSON.parse(readSecureFile(settingsPath, 0o600));
  } catch {
    return false;
  }
  const hv = doc?.env?.[HEADER_KEY];
  return typeof hv === "string" && fingerprint(hv) === expectedFingerprint;
}

/**
 * Pure plan: remove the OTLP header from `priorContent` (validated snapshot;
 * `null` = file absent) iff the installed header still matches
 * `expectedFingerprint`. `owned=false` → preserve (no write). Unrelated settings
 * and env keys are kept; the file itself is kept.
 */
export function planRemoveOtlpHeader(priorContent: string | null, expectedFingerprint: string): { owned: boolean; content: string | null } {
  if (priorContent == null) return { owned: false, content: null };
  let doc: any;
  try {
    doc = JSON.parse(priorContent);
  } catch {
    return { owned: false, content: null }; // malformed → never ours; preserve
  }
  const hv = doc?.env?.[HEADER_KEY];
  if (typeof hv !== "string" || fingerprint(hv) !== expectedFingerprint) return { owned: false, content: null };
  delete doc.env[HEADER_KEY];
  if (Object.keys(doc.env).length === 0) delete doc.env;
  return { owned: true, content: JSON.stringify(doc, null, 2) + "\n" };
}

/**
 * Remove the OTLP header from the settings file only when it is still ours
 * (fingerprint match). A user-modified header is preserved and reported. Unrelated
 * settings + env keys are kept; the write is atomic with a TOCTOU untracked+ignored
 * re-check immediately before the rename. `cwd` resolves the repo for that gate.
 */
export function removeOtlpHeader(settingsPath: string, expectedFingerprint: string, cwd: string): { removed: boolean; reason?: string } {
  if (!ownsInstalledHeader(settingsPath, expectedFingerprint)) {
    return { removed: false, reason: fs.existsSync(settingsPath) ? "header changed since install (preserved)" : "settings file absent" };
  }
  const root = resolveMainCheckoutSettings(cwd).mainWorktreeRoot;
  const doc = JSON.parse(readSecureFile(settingsPath, 0o600));
  if (doc && typeof doc === "object" && doc.env && typeof doc.env === "object") {
    delete doc.env[HEADER_KEY];
    if (Object.keys(doc.env).length === 0) delete doc.env;
  }
  safeWriteFileAtomic(settingsPath, JSON.stringify(doc, null, 2) + "\n", {
    mode: 0o600,
    requireExistingMode: 0o600,
    __beforeRename: () => assertUntrackedAndIgnored(settingsPath, root),
  });
  return { removed: true };
}
