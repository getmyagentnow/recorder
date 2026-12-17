// `gman init` and its uninstall. One command sets up capture with no hand edits:
//   1. installs (or reuses) the managed runtime under ~/.gman,
//   2. adds the seven capture hooks to the project's .claude/settings.local.json
//      (or to user settings with --user). The hook commands hold this machine's
//      paths, so they go in the file Claude Code keeps out of git, not the shared one,
//   3. points Claude Code's telemetry at the local receiver from user settings
//      (project settings can't set telemetry variables since Claude Code 2.1.282),
//      unless telemetry is already configured by someone else,
//   4. starts the recorder.
//
// Every settings edit is formatting-preserving and recorded with the file's
// original bytes, so uninstall can put an untouched file back exactly. Edits are
// journaled before they happen: a crash mid-init is rolled back on the next run.
import fs from "node:fs";
import path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { withWriterLock } from "../runtime/lock.ts";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { readManifest, writeManifest, type Manifest, type InitFileRecord, type InitRecord } from "../runtime/manifest.ts";
import { lstatSafe, readOwnedFileIfExists } from "../runtime/secure-io.ts";
import { safeWriteFileAtomic, ensureSafeDir } from "../settings/atomic-write.ts";
import { shellQuote } from "../settings/shell-quote.ts";
import { addHooks, removeHooks, setEnv, removeEnv, isEmptyDocument, parseSettings, sha256 } from "../settings/json-edit.ts";
import { LOCKED_HOOK_EVENTS } from "../../../gman-hooks/src/install/settings.ts";
import { computeDirChecksum, stableLauncherPath, currentLauncher } from "../lifecycle/promote.ts";
import { installManagedRuntimeUnderLock, uninstallManagedRuntimeUnderLock, recoverInstallUnderLock, InstallError } from "../lifecycle/managed-runtime.ts";
import { stageSelf, defaultSelfTest } from "../lifecycle/compose.ts";
import { allocateReceiverPort, classifyRecordedPort, receiverPortContent, receiverPortPath, readReceiverPort } from "../runtime/receiver-config.ts";
import { readSlotStoreState, rotationJournalPath } from "../settings/rotation-adapters.ts";
import { receiverContent } from "../settings/secret-placement.ts";
import { daemonState, daemonHoldsPort, stopDaemonCmd, waitForExit, startDetachedUnderLock } from "../daemon/control.ts";
import { ensureInstallationIdentity } from "../health/identity.ts";
import { readDeliveryTarget, setDeliveryTarget } from "../delivery/state.ts";
import { resolveInterpreter } from "../runtime/node-interpreter.ts";
import { isIgnored, isTracked } from "../settings/preflight.ts";
import { userSettingsPath, collectManagedSources, findOtelConflicts, type ManagedSource, type OtelConflict } from "./claude-config.ts";

export class InitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InitError";
  }
}

const fpBytes = (b: Buffer | string): string => "sha256:" + createHash("sha256").update(b).digest("hex");
const journalPath = (L: GmanLayout) => path.join(L.stateDir, "init-journal.json");
const backupDir = (L: GmanLayout) => path.join(L.stateDir, "init-backups");
const backupName = (realPath: string, kind: "orig" | "txn") => createHash("sha256").update(`${kind}:${realPath}`).digest("hex").slice(0, 32) + ".bak";
export const autostartMarker = (L: GmanLayout) => path.join(L.stateDir, "autostart");

/**
 * The telemetry variables GMAN owns in user settings. Logs only; metrics explicitly off.
 * The 1 s export interval keeps each tool's otel half well inside the recorder's settlement
 * window (Claude Code's default is 5 s); the export goes to loopback only.
 */
export function otelUserEnv(port: number, secret: string): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_LOGS_EXPORT_INTERVAL: "1000",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${port}/v1/logs`,
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: `x-gman-local-secret=${secret}`,
  };
}

/**
 * The hook command for one event. It names the Node binary recorded at init so
 * a session started from a GUI (where nvm's PATH is missing) still finds it; if
 * that binary has moved, it falls back to the launcher's own `#!/usr/bin/env node`.
 * `gman hook` always exits 0, so the fallback runs only when the first command
 * could not start at all.
 */
export function hookCommand(nodePath: string, launcher: string, event: string): string {
  return `${shellQuote(nodePath)} ${shellQuote(launcher)} hook ${shellQuote(event)} || ${shellQuote(launcher)} hook ${shellQuote(event)}`;
}

/** Project root: the main Git checkout when inside one, otherwise the directory itself. */
export function projectRoot(cwd: string): string {
  try {
    const top = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const inside = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (inside === "true" && top && path.basename(top) === ".git") return fs.realpathSync(path.dirname(top));
  } catch {
    /* not a git repo */
  }
  return fs.realpathSync(cwd);
}

/** The real file behind a settings path (dotfiles setups often symlink ~/.claude/settings.json). */
function realTarget(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
    // A dangling symlink: write to where it points, never replace the link.
    const st = lstatSafe(p);
    if (st?.isSymbolicLink()) return path.resolve(path.dirname(p), fs.readlinkSync(p));
    const dir = path.dirname(p);
    return lstatSafe(dir) ? path.join(fs.realpathSync(dir), path.basename(p)) : p;
  }
}

/**
 * The project file init edits. Inside the project only: a repository can ship `.claude` or the settings file as a
 * symlink, and following one out of the checkout would let a cloned repo choose where init writes.
 */
export function projectSettingsFile(project: string): string {
  const target = realTarget(path.join(project, ".claude", "settings.local.json"));
  const root = fs.realpathSync(project);
  if (!target.startsWith(root + path.sep)) {
    throw new InitError(`${path.join(project, ".claude", "settings.local.json")} points outside the project (${target}); init won't write there`);
  }
  return target;
}

function gitStatusOf(file: string, project: string): NonNullable<InitResult["hooksFileGit"]> {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: project, stdio: ["ignore", "ignore", "ignore"] });
  } catch {
    return "no-git";
  }
  if (isTracked(file, project)) return "tracked";
  return isIgnored(file, project) ? "ignored" : "not-ignored";
}

function readTarget(p: string): { bytes: Buffer; mode: number } | null {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) throw new InitError(`not a regular file: ${p}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid) throw new InitError(`not owned by the current user: ${p}`);
    return { bytes: fs.readFileSync(p), mode: st.mode & 0o777 };
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

/** Write exact bytes, refusing if the file changed since we read it. */
function casWrite(p: string, bytes: Buffer, mode: number, expectedFp: string | null): void {
  safeWriteFileAtomic(p, bytes, {
    mode,
    trustedRoot: path.dirname(p),
    __beforeRename: () => {
      const now = readTarget(p);
      if ((now ? fpBytes(now.bytes) : null) !== expectedFp) throw new InitError(`${p} changed while GMAN was editing it; nothing was overwritten, run the command again`);
    },
  });
}

function casRemove(p: string, expectedFp: string | null): void {
  const now = readTarget(p);
  if ((now ? fpBytes(now.bytes) : null) !== expectedFp) throw new InitError(`${p} changed while GMAN was editing it; nothing was removed, run the command again`);
  if (now) fs.unlinkSync(p);
}

function writeBackup(L: GmanLayout, name: string, bytes: Buffer): void {
  ensureSafeDir(backupDir(L), L.root, 0o700);
  safeWriteFileAtomic(path.join(backupDir(L), name), bytes, { mode: 0o600, trustedRoot: L.root });
}
function readBackup(L: GmanLayout, name: string, expectFp: string): Buffer {
  const raw = readOwnedFileIfExists(path.join(backupDir(L), name), L.root, 0o600);
  if (!raw) throw new InitError(`backup ${name} is missing; the original file can't be restored exactly`);
  if (fpBytes(raw) !== expectFp) throw new InitError(`backup ${name} failed its integrity check`);
  return raw;
}
function removeBackup(L: GmanLayout, name: string): void {
  const p = path.join(backupDir(L), name);
  if (lstatSafe(p)) fs.unlinkSync(p);
}

// ---- crash-safe edit transaction ----

interface JournalFile {
  path: string;
  prior_fp: string | null;
  prior_mode: number | null;
  planned_fp: string | null; // null = planned removal
  txn_backup: string | null;
}
interface InitJournal {
  attempt: string;
  files: JournalFile[];
}

interface PlannedEdit {
  path: string;
  prior: { bytes: Buffer; mode: number } | null;
  next: Buffer | null; // null = remove the file
  mode: number;
}

function writeJournal(L: GmanLayout, j: InitJournal | null): void {
  if (j == null) {
    if (lstatSafe(journalPath(L))) fs.unlinkSync(journalPath(L));
    return;
  }
  safeWriteFileAtomic(journalPath(L), JSON.stringify(j, null, 2) + "\n", { mode: 0o600, trustedRoot: L.root });
}

/** Undo whatever an interrupted attempt applied; refuse to touch a file someone else changed since. */
function rollbackJournal(L: GmanLayout, j: InitJournal): void {
  for (const f of j.files) {
    const cur = readTarget(f.path);
    const curFp = cur ? fpBytes(cur.bytes) : null;
    if (curFp === f.prior_fp) continue;
    if (curFp !== f.planned_fp) throw new InitError(`${f.path} changed after an interrupted GMAN edit; review it by hand (journal kept at ${journalPath(L)})`);
    if (f.prior_fp == null) casRemove(f.path, curFp);
    else casWrite(f.path, readBackup(L, f.txn_backup!, f.prior_fp), f.prior_mode ?? 0o644, curFp);
  }
  for (const f of j.files) if (f.txn_backup) removeBackup(L, f.txn_backup);
  writeJournal(L, null);
}

/** Converge a leftover journal: committed (manifest already reflects it) → clear; else roll back. */
export function recoverInitJournal(L: GmanLayout): "idle" | "committed" | "rolled_back" {
  const raw = readOwnedFileIfExists(journalPath(L), L.root, 0o600);
  if (!raw) return "idle";
  let j: InitJournal;
  try {
    j = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new InitError(`the init journal is unreadable; review ${journalPath(L)} by hand`);
  }
  const allAtPlanned = j.files.every((f) => {
    const cur = readTarget(f.path);
    return (cur ? fpBytes(cur.bytes) : null) === f.planned_fp;
  });
  const m = readManifest(L.manifestPath);
  const committed = allAtPlanned && j.files.every((f) => f.planned_fp == null || m?.init?.files.some((r) => r.path === f.path && r.installed_fp === f.planned_fp));
  if (committed) {
    for (const f of j.files) if (f.txn_backup) removeBackup(L, f.txn_backup);
    writeJournal(L, null);
    return "committed";
  }
  rollbackJournal(L, j);
  return "rolled_back";
}

/** Apply a set of edits atomically per file, journaled first; `commit` runs last (the manifest write). */
function applyEdits(L: GmanLayout, edits: PlannedEdit[], commit: () => void): void {
  const real = edits.filter((e) => (e.prior ? fpBytes(e.prior.bytes) : null) !== (e.next ? fpBytes(e.next) : null));
  const j: InitJournal = {
    attempt: randomBytes(8).toString("hex"),
    files: real.map((e) => ({
      path: e.path,
      prior_fp: e.prior ? fpBytes(e.prior.bytes) : null,
      prior_mode: e.prior ? e.prior.mode : null,
      planned_fp: e.next ? fpBytes(e.next) : null,
      txn_backup: e.prior ? backupName(e.path, "txn") : null,
    })),
  };
  for (const e of real) if (e.prior) writeBackup(L, backupName(e.path, "txn"), e.prior.bytes);
  writeJournal(L, j);
  try {
    for (const e of real) {
      const priorFp = e.prior ? fpBytes(e.prior.bytes) : null;
      if (e.next) {
        const dir = path.dirname(e.path);
        if (!lstatSafe(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
        casWrite(e.path, e.next, e.mode, priorFp);
      } else casRemove(e.path, priorFp);
    }
    commit();
  } catch (err) {
    try {
      rollbackJournal(L, j);
    } catch (re) {
      throw new InitError(`${err instanceof Error ? err.message : err}; rollback also failed: ${re instanceof Error ? re.message : re}`);
    }
    throw err;
  }
  for (const f of j.files) if (f.txn_backup) removeBackup(L, f.txn_backup);
  writeJournal(L, null);
}

// ---- init ----

export interface InitInput {
  L: GmanLayout;
  env: NodeJS.ProcessEnv;
  cwd: string;
  artifactPath: string;
  version: string;
  scope: "project" | "user";
  /** false: hooks only, never touch telemetry variables. */
  otel: boolean;
  /** Skip starting the recorder (tests; `--no-start`). */
  start?: boolean;
  selfTest?: (dir: string) => void;
  /** Test seams. */
  __managedSources?: ManagedSource[];
  __failBeforeCommit?: boolean;
}

export interface InitResult {
  launcher: string;
  reusedRuntime: boolean;
  /** The recorder version this run replaced, if any. */
  upgradedFrom: string | null;
  scope: "project" | "user";
  project: string | null;
  hooksFile: string;
  hooksAdded: number;
  userSettingsFile: string;
  otel: InitRecord["otel"];
  otelConflicts: OtelConflict[];
  daemon: { ok: boolean; pid?: number; port?: number; error?: string } | null;
  port: number;
  /** Git's view of the project hooks file: it holds this machine's paths, so it shouldn't be committed. */
  hooksFileGit: "ignored" | "not-ignored" | "tracked" | "no-git" | null;
}

function emptyRecord(p: string, prior: { bytes: Buffer } | null, createdDir: boolean): InitFileRecord {
  const doc = prior ? parseSettings(prior.bytes.toString("utf8"), p) : {};
  return { path: p, backup: null, original_fp: prior ? fpBytes(prior.bytes) : null, installed_fp: fpBytes(""), hooks: [], env: {}, had_hooks_key: doc.hooks !== undefined, had_env_key: doc.env !== undefined, created_dir: createdDir };
}

export async function runInit(input: InitInput): Promise<InitResult> {
  const { L, env } = input;
  if (process.platform === "win32") throw new InitError("native Windows isn't supported yet; run gman inside WSL");
  ensureLayout(L.root);

  return withWriterLock(L.lockFile, async () => {
    recoverInstallUnderLock(L);
    recoverInitJournal(L);
    if (lstatSafe(rotationJournalPath(L))) throw new InitError("a secret rotation is in progress; finish it with `gman rotate-secret --finalize` first");
    const m0 = readManifest(L.manifestPath);
    if (m0?.settings) {
      throw new InitError(
        `this machine already has a capture set up by \`gman install\` (${path.dirname(path.dirname(m0.settings.settings_path))}). ` +
          "Run `gman uninstall` in that project first; init won't rewrite hooks it didn't create."
      );
    }
    if (m0?.init && m0.init.scope !== input.scope) {
      throw new InitError(
        m0.init.scope === "user"
          ? "capture is already installed for every project (user scope); a project install would record each event twice"
          : `capture is already installed per project (${m0.init.projects.join(", ")}); remove those with \`gman uninstall --all\` before switching to user scope`
      );
    }

    // ---- targets ----
    const project = input.scope === "project" ? projectRoot(input.cwd) : null;
    const userFile = realTarget(userSettingsPath(env));
    const projectFile = project ? projectSettingsFile(project) : null;
    const hooksFile = projectFile ?? userFile;

    // ---- telemetry ownership ----
    const ownedUserKeys = new Set(Object.keys(m0?.init?.files.find((f) => f.path === userFile)?.env ?? {}));
    const managed: ManagedSource[] = input.__managedSources ?? collectManagedSources({ env });
    const userPrior = readTarget(userFile);
    const conflicts = input.otel ? findOtelConflicts({ env, userSettingsText: userPrior ? userPrior.bytes.toString("utf8") : null, managed, ownedKeys: ownedUserKeys }) : [];
    const otel: InitRecord["otel"] = !input.otel
      ? { state: "skipped", reason: "disabled with --no-otel" }
      : conflicts.length
        ? { state: "skipped", reason: `telemetry is already configured (${conflicts.map((c) => `${c.key} in ${c.where}`).join(", ")})` }
        : { state: "user-settings" };

    // ---- receiver port + loopback secret (reused across re-runs) ----
    const daemonPre = daemonState(L);
    if (daemonPre.state === "authority_unsafe") throw new InitError(`the recorder's state looks unsafe (${daemonPre.error}); check ${L.root}`);
    let port: number;
    if (readReceiverPort(L) != null) {
      const d = await classifyRecordedPort(L, (p) => daemonHoldsPort(L, p));
      if (d.action === "refuse") throw new InitError(`the recorder's port ${d.port} is in use by another program; run \`gman install --new-port\` or free the port`);
      port = d.port;
    } else port = await allocateReceiverPort();
    const slots = readSlotStoreState(L);
    if (slots.state === "unsafe_or_corrupt") throw new InitError(`the receiver secret file is unreadable (${slots.error}); check ${L.stateDir}`);
    const secret = slots.state === "present" ? slots.secrets[0] : randomBytes(32).toString("base64url");

    // ---- runtime (copied into ~/.gman so hooks never point into the npx cache) ----
    const staged = stageSelf(L, input.artifactPath);
    let runtime;
    try {
      runtime = installManagedRuntimeUnderLock({ L, version: input.version, stagedDir: staged, expectedChecksum: computeDirChecksum(staged), selfTest: input.selfTest ?? defaultSelfTest(input.version), allowUpgrade: true });
    } finally {
      if (lstatSafe(staged)) fs.rmSync(staged, { recursive: true, force: true });
    }
    ensureInstallationIdentity(L);
    if (slots.state === "absent") safeWriteFileAtomic(path.join(L.stateDir, "otlp-secret.json"), receiverContent(secret), { mode: 0o600, trustedRoot: L.root });
    safeWriteFileAtomic(receiverPortPath(L), receiverPortContent(port), { mode: 0o600, trustedRoot: L.root });
    if (readDeliveryTarget(L).kind === "loopback" && !lstatSafe(L.deliveryTargetPath)) setDeliveryTarget(L, { kind: "local" });

    // ---- settings edits ----
    const nodePath = resolveInterpreter().node_path;
    const launcher = stableLauncherPath(L);
    const cmdFor = (e: string) => hookCommand(nodePath, launcher, e);
    const newHooks = LOCKED_HOOK_EVENTS.map(cmdFor);
    const records = new Map<string, InitFileRecord>((m0?.init?.files ?? []).map((f) => [f.path, { ...f }]));
    const edits: PlannedEdit[] = [];

    const planFile = (p: string, wantHooks: boolean, wantEnv: Record<string, string> | null) => {
      const prior = readTarget(p);
      const createdDir = !lstatSafe(path.dirname(p));
      const rec = records.get(p) ?? emptyRecord(p, prior, createdDir);
      let text: string | null = prior ? prior.bytes.toString("utf8") : null;
      parseSettings(text, p); // refuse malformed before anything is written
      // Hooks GMAN added earlier with a different command (Node moved, launcher
      // path changed) are replaced; anything not in our record is never touched.
      const stale = rec.hooks.filter((c) => !newHooks.includes(c));
      if (stale.length) text = removeHooks(text, stale, { keepEmptyHooksKey: true }).text;
      let added: string[] = [];
      if (wantHooks) {
        const r = addHooks(text, LOCKED_HOOK_EVENTS, cmdFor);
        text = r.text;
        added = r.added;
        rec.hooks = newHooks;
      } else rec.hooks = rec.hooks.filter((c) => !stale.includes(c));
      if (wantEnv) {
        text = setEnv(text, wantEnv).text;
        rec.env = Object.fromEntries(Object.entries(wantEnv).map(([k, v]) => [k, sha256(v)]));
      }
      const next = Buffer.from(text ?? "", "utf8");
      if (!records.has(p) && prior) rec.backup = backupName(p, "orig");
      rec.installed_fp = fpBytes(next);
      records.set(p, rec);
      edits.push({ path: p, prior, next, mode: prior ? prior.mode : 0o644 });
      return added.length;
    };

    let hooksAdded = 0;
    const otelEnv = otel.state === "user-settings" ? otelUserEnv(port, secret) : null;
    if (projectFile) hooksAdded = planFile(projectFile, true, null);
    if (otelEnv || input.scope === "user" || records.has(userFile)) {
      const n = planFile(userFile, input.scope === "user", otelEnv ?? null);
      if (input.scope === "user") hooksAdded = n;
    }

    // First-time originals are kept until uninstall (never overwritten on re-runs).
    for (const e of edits) {
      const rec = records.get(e.path)!;
      if (rec.backup && e.prior && rec.original_fp === fpBytes(e.prior.bytes) && !lstatSafe(path.join(backupDir(L), rec.backup))) writeBackup(L, rec.backup, e.prior.bytes);
    }

    const projects = new Set(m0?.init?.projects ?? []);
    if (project) projects.add(project);
    const initRecord: InitRecord = { version: 1, scope: input.scope, otel, node_path: nodePath, projects: [...projects].sort(), files: [...records.values()] };

    applyEdits(L, edits, () => {
      if (input.__failBeforeCommit) throw new Error("injected failure before the manifest commit");
      const m = readManifest(L.manifestPath);
      if (!m) throw new InitError("the managed runtime has no manifest after install");
      writeManifest(L.manifestPath, { ...m, init: initRecord });
    });
    safeWriteFileAtomic(autostartMarker(L), "1\n", { mode: 0o600, trustedRoot: L.root });

    // ---- start (or restart onto the new runtime/config) ----
    let daemon: InitResult["daemon"] = null;
    if (input.start !== false) {
      const d = daemonState(L);
      if (d.state === "running" || d.state === "degraded") {
        stopDaemonCmd(L);
        await waitForExit(L);
      }
      const r = await startDetachedUnderLock(L, env);
      daemon = { ok: r.ok, ...(r.pid ? { pid: r.pid } : {}), ...(r.receiverPort ? { port: r.receiverPort } : {}), ...(r.error ? { error: r.error } : {}) };
    } else if (runtime.upgradedFrom) {
      // Not asked to start, but don't leave the old version running: the next hook starts this one.
      const d = daemonState(L);
      if (d.state === "running" || d.state === "degraded") {
        stopDaemonCmd(L);
        await waitForExit(L);
      }
    }

    const hooksFileGit = project ? gitStatusOf(hooksFile, project) : null;
    return { launcher: currentLauncher(L), reusedRuntime: runtime.reused, upgradedFrom: runtime.upgradedFrom, scope: input.scope, project, hooksFile, hooksAdded, userSettingsFile: userFile, otel, otelConflicts: conflicts, daemon, port, hooksFileGit };
  });
}

// ---- uninstall ----

export interface InitUninstallInput {
  L: GmanLayout;
  cwd: string;
  all: boolean;
  purge: boolean;
}

export interface FileUndo {
  path: string;
  result: "restored" | "removed-entries" | "deleted" | "unchanged";
  preservedEnv: string[];
}

export interface InitUninstallResult {
  removedProjects: string[];
  remainingProjects: string[];
  files: FileUndo[];
  runtimeRemoved: boolean;
  purged: number;
  preservedEvidence: number;
  /** The raw journal and raw store were removed (without --purge they're the only evidence uninstall deletes). */
  rawRemoved: boolean;
}

/** Undo one file: exact original bytes if untouched since, otherwise remove only GMAN's entries. */
function planUndo(L: GmanLayout, rec: InitFileRecord, dropHooks: boolean, dropEnv: boolean): { edit: PlannedEdit | null; undo: FileUndo; remaining: InitFileRecord | null } {
  const cur = readTarget(rec.path);
  const curFp = cur ? fpBytes(cur.bytes) : null;
  // Nothing of GMAN's stays in this file after this undo → it can go back to
  // exactly what it was (or away, if GMAN created it).
  const everything = (dropHooks || rec.hooks.length === 0) && (dropEnv || Object.keys(rec.env).length === 0);
  if (everything && curFp === rec.installed_fp) {
    const next = rec.original_fp ? readBackup(L, rec.backup!, rec.original_fp) : null;
    return { edit: { path: rec.path, prior: cur, next, mode: cur?.mode ?? 0o644 }, undo: { path: rec.path, result: next ? "restored" : "deleted", preservedEnv: [] }, remaining: null };
  }
  let text = cur ? cur.bytes.toString("utf8") : null;
  let preservedEnv: string[] = [];
  const keep: InitFileRecord = { ...rec };
  if (dropHooks && rec.hooks.length) {
    text = removeHooks(text, rec.hooks, { keepEmptyHooksKey: rec.had_hooks_key }).text;
    keep.hooks = [];
  }
  if (dropEnv && Object.keys(rec.env).length) {
    const r = removeEnv(text, rec.env, { keepEmptyEnvKey: rec.had_env_key });
    text = r.text;
    preservedEnv = r.preserved;
    keep.env = {};
  }
  const deleteFile = everything && rec.original_fp == null && text != null && isEmptyDocument(text);
  const next = deleteFile ? null : text == null ? null : Buffer.from(text, "utf8");
  const changed = (next ? fpBytes(next) : null) !== curFp;
  const left = keep.hooks.length || Object.keys(keep.env).length ? { ...keep, installed_fp: next ? fpBytes(next) : fpBytes("") } : null;
  return {
    edit: changed ? { path: rec.path, prior: cur, next, mode: cur?.mode ?? 0o644 } : null,
    undo: { path: rec.path, result: !changed ? "unchanged" : deleteFile ? "deleted" : "removed-entries", preservedEnv },
    remaining: left,
  };
}

export async function runInitUninstall(input: InitUninstallInput): Promise<InitUninstallResult> {
  const { L } = input;
  return withWriterLock(L.lockFile, async () => {
    recoverInitJournal(L);
    const m = readManifest(L.manifestPath);
    if (!m?.init) throw new InitError("nothing installed by `gman init` here");
    const init = m.init;

    let removeProjects: string[];
    if (init.scope === "user" || input.all) removeProjects = [...init.projects];
    else {
      const here = projectRoot(input.cwd);
      if (!init.projects.includes(here)) {
        throw new InitError(`this directory isn't enrolled. Enrolled projects: ${init.projects.join(", ") || "(none)"}. Run uninstall from one of them, or use --all`);
      }
      removeProjects = [here];
    }
    const remainingProjects = init.projects.filter((p) => !removeProjects.includes(p));
    const removeEverything = init.scope === "user" || remainingProjects.length === 0;

    const d = daemonState(L);
    if (removeEverything && (d.state === "running" || d.state === "degraded")) {
      const stop = stopDaemonCmd(L);
      if (!stop.ok && stop.reason !== "not_running_cleaned" && stop.reason !== "no_pidfile") throw new InitError(`couldn't stop the recorder (${stop.reason})`);
      await waitForExit(L);
    }

    const edits: PlannedEdit[] = [];
    const undos: FileUndo[] = [];
    const kept: InitFileRecord[] = [];
    const projectFiles = new Set(removeProjects.map((p) => realTarget(path.join(p, ".claude", "settings.local.json"))));
    const backupsToDrop: string[] = [];
    for (const rec of init.files) {
      const isProjectFile = projectFiles.has(rec.path);
      const dropHooks = isProjectFile || removeEverything;
      const dropEnv = removeEverything;
      if (!dropHooks && !dropEnv) {
        kept.push(rec);
        continue;
      }
      const u = planUndo(L, rec, dropHooks, dropEnv);
      if (u.edit) edits.push(u.edit);
      undos.push(u.undo);
      if (u.remaining) kept.push(u.remaining);
      else if (rec.backup) backupsToDrop.push(rec.backup);
    }

    applyEdits(L, edits, () => {
      if (!removeEverything) writeManifest(L.manifestPath, { ...m, init: { ...init, projects: remainingProjects, files: kept } });
    });
    for (const u of undos) {
      const rec = init.files.find((f) => f.path === u.path)!;
      if (rec.created_dir && u.result !== "unchanged") {
        try {
          fs.rmdirSync(path.dirname(u.path)); // only succeeds if we left it empty
        } catch {
          /* not empty: the user has other files there */
        }
      }
    }

    let runtimeRemoved = false;
    let purged = 0;
    let preservedEvidence = 0;
    let rawRemoved = false;
    if (removeEverything) {
      const { init: _drop, ...rest } = m;
      writeManifest(L.manifestPath, rest as Manifest);
      const r = await uninstallManagedRuntimeUnderLock({ L, purge: input.purge, dropRawContent: true });
      runtimeRemoved = true;
      // Sink config and its secrets (Postgres connection strings) go with the runtime,
      // like the enrolled credential. Nothing in any sink's database is touched.
      for (const name of [".env", "sinks.json"]) {
        const p = path.join(L.root, name);
        if (lstatSafe(p)?.isFile()) fs.rmSync(p, { force: true });
      }
      for (const name of fs.readdirSync(L.root)) if (/^worker-state\.[a-z][a-z0-9-]{0,31}\.json$/.test(name)) fs.rmSync(path.join(L.root, name), { force: true });
      purged = input.purge ? r.purged.length : 0;
      rawRemoved = r.purged.length > 0;
      preservedEvidence = r.preservedEvidence.length;
      if (input.purge) {
        for (const name of ["sessions", "view"]) {
          const p = path.join(L.root, name);
          if (lstatSafe(p)) fs.rmSync(p, { recursive: true, force: true });
        }
      }
    } else for (const b of backupsToDrop) removeBackup(L, b);

    return { removedProjects: removeProjects, remainingProjects, files: undos, runtimeRemoved, purged, preservedEvidence, rawRemoved };
  });
}

export { InstallError };
