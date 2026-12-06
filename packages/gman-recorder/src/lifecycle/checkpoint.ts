// Pre-upgrade state checkpoint + state-schema
// coordinate. A checkpoint is an atomic, integrity-verified snapshot of the
// durable state (top-level state/*.json — runtime, manifest, schema, worker/
// delivery state), taken before any migration so a state-mutating upgrade can be
// reversed. Captured evidence (journal/outbox/raw) is not snapshotted — it is
// append-only capture, never rewritten by a migration.
//
// Fail-closed invariants: state members that are not safe regular files are
// Rejected (never silently omitted); publication and restoration fsync durably
// (a failure is a typed CheckpointError, not best-effort); restore binds the
// written bytes to the verified fingerprints and asserts exact final membership
// (set + hashes) before reporting success; removal of migration-added members and
// of checkpoints is verified.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { safeWriteFileAtomic, assertContainedNoFollow } from "../settings/atomic-write.ts";
import type { GmanLayout } from "../runtime/paths.ts";

const fingerprint = (b: Buffer): string => "sha256:" + createHash("sha256").update(b).digest("hex");

export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckpointError";
  }
}

export interface CheckpointMeta {
  checkpoint_version: 1;
  id: string;
  from_version: string;
  from_state_schema: number | null;
  files: { name: string; fingerprint: string }[];
}

const isSafeName = (id: string): boolean => /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== "..";

// State files that are transaction control, not snapshottable state: the upgrade
// journal must survive a checkpoint restore, so it is never captured or removed.
const RESERVED_STATE_FILES = new Set(["upgrade-journal.json"]);

function readSecure(p: string, expectMode = 0o600): Buffer {
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    if (e && e.code === "ELOOP") throw new CheckpointError(`refusing symlinked file: ${p}`);
    throw new CheckpointError(`file unreadable (${e?.code ?? "?"}): ${p}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new CheckpointError(`not a regular file: ${p}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid) throw new CheckpointError(`not owned by the current user: ${p}`);
    if ((st.mode & 0o777) !== expectMode) throw new CheckpointError(`unexpected mode ${(st.mode & 0o777).toString(8)} (want ${expectMode.toString(8)}): ${p}`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Every top-level state/*.json entry (name + lstat), excluding the reserved journal. */
function enumerateStateJson(L: GmanLayout): { name: string; st: fs.Stats }[] {
  return fs
    .readdirSync(L.stateDir)
    .filter((name) => name.endsWith(".json") && !RESERVED_STATE_FILES.has(name))
    .map((name) => ({ name, st: fs.lstatSync(path.join(L.stateDir, name)) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** Snapshottable state file names — rejects any non-regular/symlink member (fail-closed). */
function stateFilesStrict(L: GmanLayout): string[] {
  const out: string[] = [];
  for (const { name, st } of enumerateStateJson(L)) {
    if (st.isSymbolicLink() || !st.isFile()) throw new CheckpointError(`refusing unsafe state member (symlink/non-regular): ${name}`);
    if (!isSafeName(name)) throw new CheckpointError(`refusing unsafe state member name: ${name}`);
    out.push(name);
  }
  return out;
}

function fsyncDirOrThrow(dir: string, op: string): void {
  let fd: number;
  try {
    fd = fs.openSync(dir, "r");
  } catch (e: any) {
    throw new CheckpointError(`could not open directory to fsync after ${op}: ${dir}`);
  }
  try {
    fs.fsyncSync(fd);
  } catch {
    throw new CheckpointError(`directory fsync failed after ${op}; not durable — refusing to report success: ${dir}`);
  } finally {
    fs.closeSync(fd);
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

// ---- state-schema coordinate ----

export function readStateSchema(L: GmanLayout): number | null {
  if (!safeLstat(L.stateSchemaPath)) return null;
  let obj: any;
  try {
    obj = JSON.parse(readSecure(L.stateSchemaPath).toString("utf8"));
  } catch (e) {
    if (e instanceof CheckpointError) throw e;
    throw new CheckpointError(`state-schema is unreadable/corrupt: ${e instanceof Error ? e.message : e}`);
  }
  if (typeof obj?.state_schema !== "number" || !Number.isInteger(obj.state_schema) || obj.state_schema < 0) {
    throw new CheckpointError("state-schema value is not a non-negative integer");
  }
  return obj.state_schema;
}

export function writeStateSchema(L: GmanLayout, n: number): void {
  if (!Number.isInteger(n) || n < 0) throw new CheckpointError(`invalid state schema: ${n}`);
  safeWriteFileAtomic(L.stateSchemaPath, JSON.stringify({ state_schema: n }, null, 2) + "\n", { mode: 0o600 });
}

// ---- checkpoint create / verify / restore / remove ----

/** Snapshot current state atomically into checkpoints/<id>/ with a fingerprint manifest. */
export function createCheckpoint(L: GmanLayout, id: string, meta: { fromVersion: string; fromStateSchema: number | null }): CheckpointMeta {
  if (!isSafeName(id)) throw new CheckpointError(`unsafe checkpoint id: ${id}`);
  const finalDir = path.join(L.checkpointsDir, id);
  if (safeLstat(finalDir)) throw new CheckpointError(`checkpoint already exists: ${id}`);
  const names = stateFilesStrict(L); // rejects unsafe members up front
  const tmpDir = path.join(L.checkpointsDir, `.${id}.${randomBytes(6).toString("hex")}.tmp`);
  fs.mkdirSync(tmpDir, { mode: 0o700 });
  fs.chmodSync(tmpDir, 0o700);
  try {
    const files: { name: string; fingerprint: string }[] = [];
    for (const name of names) {
      const bytes = readSecure(path.join(L.stateDir, name));
      safeWriteFileAtomic(path.join(tmpDir, name), bytes, { mode: 0o600 });
      files.push({ name, fingerprint: fingerprint(bytes) });
    }
    const cm: CheckpointMeta = { checkpoint_version: 1, id, from_version: meta.fromVersion, from_state_schema: meta.fromStateSchema, files };
    safeWriteFileAtomic(path.join(tmpDir, "checkpoint.json"), JSON.stringify(cm, null, 2) + "\n", { mode: 0o600 });
    fsyncDirOrThrow(tmpDir, "checkpoint stage");
    fs.renameSync(tmpDir, finalDir); // atomic publish of the whole checkpoint
    fsyncDirOrThrow(L.checkpointsDir, "checkpoint publish");
    return cm;
  } catch (e) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best effort on the scratch dir only */
    }
    throw e;
  }
}

/** Load + fully verify a checkpoint, returning its meta and the fingerprint-bound bytes. */
export function loadCheckpoint(L: GmanLayout, id: string): { meta: CheckpointMeta; bytes: Map<string, Buffer> } {
  if (!isSafeName(id)) throw new CheckpointError(`unsafe checkpoint id: ${id}`);
  const dir = path.join(L.checkpointsDir, id);
  let dst: fs.Stats | null;
  try {
    dst = assertContainedNoFollow(dir, L.root);
  } catch (e: any) {
    throw new CheckpointError(`unsafe checkpoint path: ${e?.message ?? e}`);
  }
  if (!dst || dst.isSymbolicLink() || !dst.isDirectory()) throw new CheckpointError(`checkpoint is missing or not a directory: ${id}`);

  let cm: CheckpointMeta;
  try {
    cm = JSON.parse(readSecure(path.join(dir, "checkpoint.json")).toString("utf8"));
  } catch (e) {
    if (e instanceof CheckpointError) throw e;
    throw new CheckpointError(`checkpoint manifest unreadable/corrupt: ${e instanceof Error ? e.message : e}`);
  }
  if (cm?.checkpoint_version !== 1 || cm.id !== id || !Array.isArray(cm.files)) throw new CheckpointError(`checkpoint manifest is malformed: ${id}`);
  if (typeof cm.from_version !== "string" || !cm.from_version) throw new CheckpointError(`checkpoint from_version is invalid: ${id}`);
  if (!(cm.from_state_schema === null || (Number.isInteger(cm.from_state_schema) && cm.from_state_schema >= 0))) throw new CheckpointError(`checkpoint from_state_schema is invalid: ${id}`);

  const bytes = new Map<string, Buffer>();
  for (const f of cm.files) {
    if (typeof f?.name !== "string" || !isSafeName(f.name) || f.name === "checkpoint.json" || !/^sha256:[0-9a-f]{64}$/.test(f?.fingerprint ?? "")) {
      throw new CheckpointError(`checkpoint file entry is malformed: ${id}`);
    }
    const b = readSecure(path.join(dir, f.name));
    if (fingerprint(b) !== f.fingerprint) throw new CheckpointError(`checkpoint file failed integrity check: ${f.name}`);
    bytes.set(f.name, b);
  }

  // manifest entries must be unique, and the checkpoint directory's members must
  // Exactly equal {checkpoint.json} ∪ {manifest names} — no omission, extra, or duplicate.
  const names = cm.files.map((f) => f.name);
  if (new Set(names).size !== names.length) throw new CheckpointError(`checkpoint manifest has duplicate entries: ${id}`);
  const actual = fs.readdirSync(dir).sort();
  const expected = ["checkpoint.json", ...names].sort();
  if (actual.length !== expected.length || !actual.every((n, i) => n === expected[i])) {
    throw new CheckpointError(`checkpoint directory membership does not match its manifest (have [${actual.join(", ")}], want [${expected.join(", ")}]): ${id}`);
  }

  // the captured schema file (if any) must agree with from_state_schema
  const hasSchema = names.includes("state-schema.json");
  if (hasSchema) {
    let val: any;
    try {
      val = JSON.parse(bytes.get("state-schema.json")!.toString("utf8"))?.state_schema;
    } catch {
      throw new CheckpointError(`captured state-schema.json is corrupt: ${id}`);
    }
    if (val !== cm.from_state_schema) throw new CheckpointError(`checkpoint from_state_schema (${cm.from_state_schema}) disagrees with the captured schema (${val}): ${id}`);
  } else if (cm.from_state_schema !== null) {
    throw new CheckpointError(`checkpoint claims from_state_schema ${cm.from_state_schema} but captured no state-schema.json: ${id}`);
  }

  return { meta: cm, bytes };
}

export function verifyCheckpoint(L: GmanLayout, id: string): CheckpointMeta {
  return loadCheckpoint(L, id).meta;
}

/** Verifiably remove a checkpoint directory (contained, no-follow); a survivor is a typed error. */
export function removeCheckpoint(L: GmanLayout, id: string): void {
  if (!isSafeName(id)) throw new CheckpointError(`unsafe checkpoint id: ${id}`);
  const dir = path.join(L.checkpointsDir, id);
  if (!safeLstat(dir)) return;
  try {
    assertContainedNoFollow(dir, L.root);
  } catch (e: any) {
    throw new CheckpointError(`refusing to remove unsafe checkpoint path: ${e?.message ?? e}`);
  }
  try {
    fs.rmSync(dir, { recursive: true });
  } catch {
    /* verify below */
  }
  if (safeLstat(dir)) throw new CheckpointError(`checkpoint could not be removed: ${dir}`);
  fsyncDirOrThrow(L.checkpointsDir, "checkpoint remove");
}

/**
 * Restore state to its exact pre-upgrade shape: remove every top-level state
 * member not in the checkpoint (including migration-added directories), rewrite
 * the checkpoint's fingerprint-bound bytes, then assert exact final membership
 * (name set + hashes) before returning. Any deviation is a typed CheckpointError.
 */
export function restoreCheckpoint(L: GmanLayout, id: string): void {
  const { meta, bytes } = loadCheckpoint(L, id);
  const keep = new Set(meta.files.map((f) => f.name));

  // remove any top-level *.json state member (file or dir or symlink) not in the
  // checkpoint — a migration-added member must not survive.
  for (const name of fs.readdirSync(L.stateDir)) {
    if (!name.endsWith(".json") || RESERVED_STATE_FILES.has(name) || keep.has(name)) continue;
    const p = path.join(L.stateDir, name);
    try {
      fs.rmSync(p, { recursive: true });
    } catch {
      /* verify below */
    }
    if (safeLstat(p)) throw new CheckpointError(`could not remove migration-added state member: ${name}`);
  }

  // restore the verified bytes (bound to the checked fingerprints)
  for (const f of meta.files) {
    safeWriteFileAtomic(path.join(L.stateDir, f.name), bytes.get(f.name)!, { mode: 0o600 });
  }

  // assert exact final membership + hashes
  const finalNames = stateFilesStrict(L); // throws if any unsafe member remains
  if (finalNames.length !== keep.size || !finalNames.every((n) => keep.has(n))) {
    throw new CheckpointError(`restore did not reproduce exact state membership (have [${finalNames.join(", ")}], want [${[...keep].join(", ")}])`);
  }
  for (const f of meta.files) {
    const got = fingerprint(readSecure(path.join(L.stateDir, f.name)));
    if (got !== f.fingerprint) throw new CheckpointError(`restored file does not match its checkpoint fingerprint: ${f.name}`);
  }
}
