// Owner manifest. Records what the recorder owns
// so uninstall removes only GMAN-managed paths and preserves captured state, and
// so upgrade/uninstall can decide "still ours & unchanged?" by fingerprint. The
// manifest holds sha256 fingerprints only — never the OTLP secret, the header
// value, or any credential. Written 0600 and atomically; read back no-follow with
// owner/mode/type + schema validation.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { safeWriteFileAtomic, assertContainedNoFollow } from "../settings/atomic-write.ts";
import type { GmanLayout } from "./paths.ts";

export const fingerprint = (value: string): string => "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");

export const MANIFEST_VERSION = 1 as const;

// Uninstall authority is a closed allowlist of logical ownership IDs — never
// arbitrary paths. Each ID maps to a fixed managed location under the layout.
// Captured-evidence IDs are deliberately absent from the removable set: they are
// preserved unless an explicit --purge invokes purgeBoundary().
export const OWNED_IDS = ["bin", "state", "credentials", "consent"] as const;
export type OwnedId = (typeof OWNED_IDS)[number];
export const EVIDENCE_IDS = ["journal", "queue", "outbox", "raw", "installation_id", "installation_seq"] as const;
export type EvidenceId = (typeof EVIDENCE_IDS)[number];

type Kind = "dir" | "file";
interface Loc {
  at: (L: GmanLayout) => string;
  kind: Kind;
}
const OWNED_LOCATION: Record<OwnedId, Loc> = {
  bin: { at: (L) => L.binDir, kind: "dir" },
  state: { at: (L) => L.stateDir, kind: "dir" },
  credentials: { at: (L) => L.credentialsPath, kind: "file" },
  consent: { at: (L) => L.consentPath, kind: "file" },
};
const EVIDENCE_LOCATION: Record<EvidenceId, Loc> = {
  journal: { at: (L) => L.journalDir, kind: "dir" },
  queue: { at: (L) => L.queueDir, kind: "dir" },
  outbox: { at: (L) => L.outboxDir, kind: "dir" },
  raw: { at: (L) => L.rawDir, kind: "dir" },
  // Installation identity + seq share the evidence lifecycle — ordinary
  // uninstall preserves them (they are not valid `owned` entries), --purge
  // removes both together so a reinstall after purge mints a new identity.
  installation_id: { at: (L) => L.installationIdPath, kind: "file" },
  installation_seq: { at: (L) => L.installationSeqPath, kind: "file" },
};

// Injectable uid seam for deterministic wrong-owner tests where CI cannot chown.
let _getuid: () => number = () => (typeof process.getuid === "function" ? process.getuid() : -1);
export function __setGetuidForTest(fn: (() => number) | null): void {
  _getuid = fn ?? (() => (typeof process.getuid === "function" ? process.getuid() : -1));
}

export interface Manifest {
  manifest_version: 1;
  recorder_version: string;
  /**
   * Managed ownership IDs (a subset of OWNED_IDS). Uninstall re-derives each ID's
   * absolute location under the trusted layout and re-validates it with a full
   * no-follow component walk. Evidence IDs are not permitted here, so ordinary
   * uninstall can never authorize deleting captured state.
   */
  owned: OwnedId[];
  /** Fingerprints of the installed settings header + managed hook command (no plaintext). */
  settings?: {
    settings_path: string;
    header_fingerprint: string;
    hook_command_fingerprint: string;
    /** The settings-install attempt nonce that committed this record (commit binding). */
    attempt?: string;
    /** Per-key ownership of the complete GMAN-written OTel env block: Key → sha256(value). */
    otel_keys?: Record<string, string>;
  };
  /** Ownership fingerprint of an appended info/exclude entry, for safe removal. */
  exclude?: {
    exclude_path: string;
    content_fingerprint: string;
  };
  /**
   * Present when this install was made by `gman init`. Optional and additive:
   * a recorder that predates it ignores the field and keeps working.
   */
  init?: InitRecord;
}

/** One settings file `gman init` wrote to, with enough to undo it exactly. */
export interface InitFileRecord {
  /** Real (symlink-resolved) path of the file that was edited. */
  path: string;
  /** Backup of the original bytes in state/init-backups/, or null if the file did not exist. */
  backup: string | null;
  original_fp: string | null;
  /** Fingerprint of the file as GMAN last left it; equal on uninstall → restore the original bytes exactly. */
  installed_fp: string;
  /** Hook commands GMAN added to this file. */
  hooks: string[];
  /** Env keys GMAN set in this file → sha256 of the value it wrote. */
  env: Record<string, string>;
  /** Containers that existed before GMAN touched the file (kept even if emptied). */
  had_hooks_key: boolean;
  had_env_key: boolean;
  /** GMAN created the file's parent directory (removed again if left empty). */
  created_dir: boolean;
}

export interface InitRecord {
  version: 1;
  /** "project": hooks per enrolled repo; "user": hooks in user settings (every project). */
  scope: "project" | "user";
  /** Whether GMAN owns the telemetry variables in user settings, and if not, why. */
  otel: { state: "user-settings" } | { state: "skipped"; reason: string };
  /** Node binary the hook commands name first. */
  node_path: string;
  /** Enrolled project roots (project scope). */
  projects: string[];
  files: InitFileRecord[];
}

const isSha256 = (v: unknown): v is string => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v);

/** A durable manifest file is unsafe, corrupt, or schema-invalid. */
export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestError";
  }
}

export function writeManifest(manifestPath: string, m: Manifest): void {
  validate(m);
  safeWriteFileAtomic(manifestPath, JSON.stringify(m, null, 2) + "\n", { mode: 0o600 });
}

/** Read + validate the manifest through a no-follow FD (safety + schema). Absent → null. */
export function readManifest(manifestPath: string): Manifest | null {
  if (!safeLstat(manifestPath)) return null;
  let fd: number;
  try {
    fd = fs.openSync(manifestPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e: any) {
    if (e && e.code === "ELOOP") throw new ManifestError(`refusing symlinked manifest: ${manifestPath}`);
    throw new ManifestError(`manifest is unsafe or unreadable (${e?.code ?? "?"}): ${manifestPath}`);
  }
  let raw: string;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new ManifestError(`manifest is not a regular file: ${manifestPath}`);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (uid >= 0 && st.uid !== uid) throw new ManifestError(`manifest is unsafe: not owned by the current user: ${manifestPath}`);
    if ((st.mode & 0o777) !== 0o600) throw new ManifestError(`manifest is unsafe: mode ${(st.mode & 0o777).toString(8)} (want 600): ${manifestPath}`);
    raw = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new ManifestError("manifest is not valid JSON");
  }
  validate(obj);
  return obj as Manifest;
}

function validate(m: any): void {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new ManifestError("manifest is not an object");
  if (m.manifest_version !== MANIFEST_VERSION) throw new ManifestError(`unsupported manifest_version: ${String(m.manifest_version)}`);
  if (typeof m.recorder_version !== "string" || !m.recorder_version) throw new ManifestError("manifest recorder_version missing");
  if (!Array.isArray(m.owned) || !m.owned.every((id: unknown) => (OWNED_IDS as readonly string[]).includes(id as string))) {
    throw new ManifestError(`manifest owned must be a subset of [${OWNED_IDS.join(", ")}] (evidence and arbitrary paths are not removable here)`);
  }
  if (m.settings !== undefined) {
    const s = m.settings;
    if (!s || typeof s.settings_path !== "string" || !isSha256(s.header_fingerprint) || !isSha256(s.hook_command_fingerprint)) {
      throw new ManifestError("manifest settings fingerprints are malformed");
    }
    if (s.attempt !== undefined && (typeof s.attempt !== "string" || !s.attempt)) throw new ManifestError("manifest settings attempt is malformed");
    if (s.otel_keys !== undefined) {
      if (!s.otel_keys || typeof s.otel_keys !== "object" || Array.isArray(s.otel_keys)) throw new ManifestError("manifest otel_keys is malformed");
      for (const [k, v] of Object.entries(s.otel_keys)) {
        if (typeof k !== "string" || !k || !isSha256(v)) throw new ManifestError("manifest otel_keys entry is malformed");
      }
    }
  }
  if (m.init !== undefined) validateInit(m.init);
  if (m.exclude !== undefined) {
    const e = m.exclude;
    if (!e || typeof e.exclude_path !== "string" || !isSha256(e.content_fingerprint)) {
      throw new ManifestError("manifest exclude fingerprint is malformed");
    }
  }
}

function validateInit(i: any): void {
  const bad = (what: string) => new ManifestError(`manifest init record is malformed (${what})`);
  if (!i || typeof i !== "object" || i.version !== 1) throw bad("version");
  if (i.scope !== "project" && i.scope !== "user") throw bad("scope");
  if (!i.otel || (i.otel.state !== "user-settings" && !(i.otel.state === "skipped" && typeof i.otel.reason === "string"))) throw bad("otel");
  if (typeof i.node_path !== "string" || !i.node_path) throw bad("node_path");
  if (!Array.isArray(i.projects) || !i.projects.every((p: unknown) => typeof p === "string" && p)) throw bad("projects");
  if (!Array.isArray(i.files)) throw bad("files");
  for (const f of i.files) {
    if (!f || typeof f.path !== "string" || !f.path) throw bad("file path");
    if (f.backup !== null && (typeof f.backup !== "string" || !/^[0-9a-f]{16,64}\.bak$/.test(f.backup))) throw bad("file backup");
    if (f.original_fp !== null && !isSha256(f.original_fp)) throw bad("file original_fp");
    if ((f.backup === null) !== (f.original_fp === null)) throw bad("file backup/original pairing");
    if (!isSha256(f.installed_fp)) throw bad("file installed_fp");
    if (!Array.isArray(f.hooks) || !f.hooks.every((c: unknown) => typeof c === "string")) throw bad("file hooks");
    if (!f.env || typeof f.env !== "object" || Array.isArray(f.env) || !Object.values(f.env).every(isSha256)) throw bad("file env");
    if (typeof f.had_hooks_key !== "boolean" || typeof f.had_env_key !== "boolean" || typeof f.created_dir !== "boolean") throw bad("file flags");
  }
}

/** Record an owned ID (idempotent, order-preserving). Pure. */
export function withOwnedId(m: Manifest, id: OwnedId): Manifest {
  if (!(OWNED_IDS as readonly string[]).includes(id)) throw new ManifestError(`unknown owned id: ${id}`);
  if (m.owned.includes(id)) return m;
  return { ...m, owned: [...m.owned, id] };
}

/**
 * Re-derive an ID's absolute location and validate it fully: reachable under the
 * managed root with no symlinked component, not the root, and — when the target
 * exists — of the expected final kind, owned by the current user, with an
 * owner-only safe mode (no group/other bits). An absent target is allowed (a
 * no-op removal). A directory flipped to 0777, a file of the wrong type, or a
 * wrong-owner target is refused.
 */
function resolveRemovable(loc: Loc, L: GmanLayout, label: string): string {
  const root = path.resolve(L.root);
  const d = path.resolve(loc.at(L));
  if (d === root) throw new ManifestError(`refusing to remove GMAN_HOME root (${label})`);
  let st: fs.Stats | null;
  try {
    st = assertContainedNoFollow(d, root); // rejects any symlinked component
  } catch (e: any) {
    throw new ManifestError(`unsafe removal target (${label}): ${e?.message ?? e}`);
  }
  if (st) {
    if (st.isSymbolicLink()) throw new ManifestError(`removal target is a symlink; refusing (${label}): ${d}`);
    const uid = _getuid();
    if (uid >= 0 && st.uid !== uid) throw new ManifestError(`removal target is not owned by the current user (${label}): ${d}`);
    if ((st.mode & 0o077) !== 0) throw new ManifestError(`removal target has an unsafe mode ${(st.mode & 0o777).toString(8)} (${label}): ${d}`);
    if (loc.kind === "dir" && !st.isDirectory()) throw new ManifestError(`removal target is not a directory (${label}): ${d}`);
    if (loc.kind === "file" && !st.isFile()) throw new ManifestError(`removal target is not a regular file (${label}): ${d}`);
  }
  return d;
}

/**
 * The exact set of absolute paths uninstall may remove: each manifest ownership
 * ID mapped to its fixed managed location and re-validated under the trusted
 * layout (containment + final type/owner/mode). Captured-evidence locations are
 * structurally excluded (evidence IDs are not valid `owned` entries). Settings
 * and info/exclude are not here — they remain separate, fingerprint-gated
 * operations.
 */
export function removalBoundary(m: Manifest, L: GmanLayout): string[] {
  return m.owned.map((id) => {
    if (!(OWNED_IDS as readonly string[]).includes(id)) throw new ManifestError(`unknown owned id: ${id}`);
    return resolveRemovable(OWNED_LOCATION[id], L, id);
  });
}

/**
 * Captured-evidence paths, removed only by an explicit `--purge` — never derived
 * from `owned`. Validated the same way. This is the sole authority for deleting
 * journal/outbox/raw.
 */
export function purgeBoundary(L: GmanLayout): string[] {
  return EVIDENCE_IDS.map((id) => resolveRemovable(EVIDENCE_LOCATION[id], L, id));
}

/**
 * The evidence that can hold content (raw hook and telemetry payloads, unstripped). Removed by `gman init`'s
 * uninstall even without --purge: once the recorder is gone nothing would expire it.
 */
export function rawContentBoundary(L: GmanLayout): string[] {
  return (["journal", "raw"] as const).map((id) => resolveRemovable(EVIDENCE_LOCATION[id], L, id));
}

function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}
