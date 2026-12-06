// GMAN_HOME resolution + managed-runtime layout.
//
// `~/.gman` is shell notation only; the runtime resolves an absolute, real home
// directory (never a literal `~`, which a shell would not expand inside a hook
// command or a file). `GMAN_HOME` may override the default, but must be absolute.
// Every managed directory is created and validated under the resolved root using
// the hardened component-walk from the settings primitives (owner + mode + no
// symlink/non-dir/group-world-writable intermediates).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureSafeDir, assertSafeParent } from "../settings/atomic-write.ts";

export interface GmanLayout {
  /** Absolute managed-runtime root (`<home>/.gman` by default). */
  root: string;
  // managed runtime
  binDir: string; // <root>/bin
  stagingDir: string; // <root>/bin/staging
  versionsDir: string; // <root>/bin/versions
  currentLink: string; // <root>/bin/current  (atomically-swapped symlink)
  lockFile: string; // <root>/.writer-lock    (single-writer lock; outside every removable boundary)
  // durable state (0600 files, 0700 dirs)
  stateDir: string; // <root>/state
  runtimePath: string; // <root>/state/runtime.json     (recorded interpreter; 0600)
  manifestPath: string; // <root>/state/manifest.json    (owner manifest; fingerprints only)
  stateSchemaPath: string; // <root>/state/state-schema.json  (state schema version; 0600)
  installJournalPath: string; // <root>/state/install-journal.json  (durable install transaction)
  deliveryTargetPath: string; // <root>/state/delivery-target.json  (configured target identity; non-secret)
  checkpointsDir: string; // <root>/state/checkpoints    (pre-upgrade state checkpoints)
  credentialsPath: string; // <root>/credentials.json    (0600)
  consentPath: string; // <root>/consent.json            (non-secret forwarding consent)
  // captured evidence (preserved across uninstall unless --purge)
  journalDir: string; // <root>/journal
  queueDir: string; // <root>/queue     (pending deliveries)
  outboxDir: string; // <root>/outbox
  rawDir: string; // <root>/raw
  // installation identity: both files share one lifecycle — they survive
  // ordinary uninstall (they are not owned-runtime state) and are deleted only
  // by --purge. Retaining the id while resetting seq would make every
  // post-reinstall health report acknowledged-stale forever.
  installationIdPath: string; // <root>/installation-id   (UUIDv4, 0600)
  installationSeqPath: string; // <root>/installation-seq (next seq, 0600, fsynced)
}

/** Resolve the absolute managed-runtime root. `GMAN_HOME` (if set) must be absolute. */
export function resolveGmanHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GMAN_HOME;
  if (override != null && override !== "") {
    if (!path.isAbsolute(override) || override.includes("~")) {
      throw new Error(`GMAN_HOME must be an absolute path (no ~): ${override}`);
    }
    return path.resolve(override);
  }
  const home = os.homedir();
  if (!home || !path.isAbsolute(home)) throw new Error(`could not resolve an absolute home directory (got: ${home})`);
  return path.join(path.resolve(home), ".gman");
}

/** Compute the full managed-runtime layout for a resolved root (no filesystem writes). */
export function layout(root: string): GmanLayout {
  if (!path.isAbsolute(root) || root.includes("~")) throw new Error(`GMAN_HOME must be absolute (no ~): ${root}`);
  const binDir = path.join(root, "bin");
  const stateDir = path.join(root, "state");
  return {
    root,
    binDir,
    stagingDir: path.join(binDir, "staging"),
    versionsDir: path.join(binDir, "versions"),
    currentLink: path.join(binDir, "current"),
    lockFile: path.join(root, ".writer-lock"),
    stateDir,
    runtimePath: path.join(stateDir, "runtime.json"),
    manifestPath: path.join(stateDir, "manifest.json"),
    stateSchemaPath: path.join(stateDir, "state-schema.json"),
    installJournalPath: path.join(stateDir, "install-journal.json"),
    deliveryTargetPath: path.join(stateDir, "delivery-target.json"),
    checkpointsDir: path.join(stateDir, "checkpoints"),
    credentialsPath: path.join(root, "credentials.json"),
    consentPath: path.join(root, "consent.json"),
    journalDir: path.join(root, "journal"),
    queueDir: path.join(root, "queue"),
    outboxDir: path.join(root, "outbox"),
    rawDir: path.join(root, "raw"),
    installationIdPath: path.join(root, "installation-id"),
    installationSeqPath: path.join(root, "installation-seq"),
  };
}

/**
 * Create + validate the managed-runtime directory tree, fail-closed. The root is
 * created (0700) if absent and then validated as the trusted root; every child
 * directory is created via the safe component walk. Returns the layout.
 */
export function ensureLayout(root: string): GmanLayout {
  const L = layout(root);
  // Root: create if absent, then require a real, user-owned, 0700-tight dir.
  const rootSt = safeLstat(L.root);
  if (!rootSt) {
    assertSafeParent(path.dirname(L.root)); // parent (the home dir) must itself be safe
    fs.mkdirSync(L.root, { mode: 0o700 });
    fs.chmodSync(L.root, 0o700);
  } else {
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) throw new Error(`GMAN_HOME is not a real directory: ${L.root}`);
    if ((rootSt.mode & 0o777) & 0o077) throw new Error(`GMAN_HOME must not be group/other-accessible (mode ${(rootSt.mode & 0o777).toString(8)}): ${L.root}`);
  }
  for (const dir of [L.binDir, L.stagingDir, L.versionsDir, L.stateDir, L.checkpointsDir, L.journalDir, L.queueDir, L.outboxDir, L.rawDir]) {
    ensureSafeDir(dir, L.root, 0o700);
    // The managed tree is uniformly owner-only (0700), consistent with the manifest
    // removal boundary. Enforce it even on a pre-existing dir that some other path
    // (e.g. a recursive mkdir) may have created group/other-readable.
    fs.chmodSync(dir, 0o700);
  }
  return L;
}

function safeLstat(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}
