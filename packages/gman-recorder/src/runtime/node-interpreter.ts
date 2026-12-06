// Node interpreter model (locked: supported system
// Node 22/24, not bundled). The installer resolves and records the absolute
// interpreter path + version in 0600 state before any configuration mutation; the
// launcher revalidates that record on every run. A missing / moved / unsupported
// interpreter yields a typed ManagedRuntimeError and never mutates settings.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { safeWriteFileAtomic, assertSafeTarget } from "../settings/atomic-write.ts";

export const SUPPORTED_MAJORS: readonly number[] = [22, 24, 26];

/** A managed-runtime precondition failed; callers must not mutate settings. */
export class ManagedRuntimeError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "ManagedRuntimeError";
  }
}

export interface InterpreterRecord {
  node_path: string; // absolute path to the node binary
  node_version: string; // e.g. "v22.22.3"
  node_major: number;
}

function majorOf(version: string): number {
  const m = /^v?(\d+)\./.exec(version);
  if (!m) throw new ManagedRuntimeError(`unrecognized Node version string: ${version}`, "node_version_unparsable");
  return Number(m[1]);
}

function assertSupported(major: number, version: string): void {
  if (!SUPPORTED_MAJORS.includes(major)) {
    throw new ManagedRuntimeError(`unsupported Node ${version}; the recorder requires Node ${SUPPORTED_MAJORS.join(" or ")}`, "node_unsupported");
  }
}

/** Resolve the interpreter running this process; refuse an unsupported major. */
export function resolveInterpreter(): InterpreterRecord {
  const node_path = process.execPath;
  const node_version = process.version;
  const node_major = majorOf(node_version);
  assertSupported(node_major, node_version);
  return { node_path, node_version, node_major };
}

/** Record the interpreter to 0600 state (atomic). Call before any config mutation. */
export function recordInterpreter(runtimePath: string, rec: InterpreterRecord): void {
  const doc = { node_path: rec.node_path, node_version: rec.node_version, node_major: rec.node_major };
  safeWriteFileAtomic(runtimePath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
}

/** Ask a node binary for its own version (no shell; absolute path only). */
function probeVersion(nodePath: string): string {
  const out = execFileSync(nodePath, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
  return out.trim();
}

/**
 * Revalidate the recorded interpreter on each launch: the recorded path must
 * still exist as a regular/executable file, report the recorded version, and be
 * a supported major. Any failure is typed and settings are left untouched.
 */
export function revalidateInterpreter(runtimePath: string): InterpreterRecord {
  let raw: string;
  try {
    assertSafeTarget(runtimePath, { requireOwner: true, requireExistingMode: 0o600 });
    raw = fs.readFileSync(runtimePath, "utf8");
  } catch (e: any) {
    throw new ManagedRuntimeError(`interpreter record missing or unsafe: ${runtimePath} (${e?.message ?? e})`, "record_unreadable");
  }
  let rec: InterpreterRecord;
  try {
    const o = JSON.parse(raw);
    rec = { node_path: o.node_path, node_version: o.node_version, node_major: o.node_major };
  } catch {
    throw new ManagedRuntimeError(`interpreter record is not valid JSON: ${runtimePath}`, "record_corrupt");
  }
  if (typeof rec.node_path !== "string" || !rec.node_path) throw new ManagedRuntimeError("interpreter record has no node_path", "record_invalid");

  const st = safeStat(rec.node_path);
  if (!st) throw new ManagedRuntimeError(`recorded Node interpreter is missing or moved: ${rec.node_path}`, "node_missing");
  if (!st.isFile()) throw new ManagedRuntimeError(`recorded Node interpreter is not a regular file: ${rec.node_path}`, "node_not_regular");
  try {
    fs.accessSync(rec.node_path, fs.constants.X_OK);
  } catch {
    throw new ManagedRuntimeError(`recorded Node interpreter is not executable: ${rec.node_path}`, "node_not_executable");
  }

  let live: string;
  try {
    live = probeVersion(rec.node_path);
  } catch (e: any) {
    throw new ManagedRuntimeError(`recorded Node interpreter failed to report a version: ${rec.node_path}`, "node_unprobeable");
  }
  const liveMajor = majorOf(live);
  assertSupported(liveMajor, live);
  if (live !== rec.node_version) {
    throw new ManagedRuntimeError(`recorded Node interpreter changed version (recorded ${rec.node_version}, now ${live}); re-run install to rebind`, "node_version_drift");
  }
  return { node_path: rec.node_path, node_version: live, node_major: liveMajor };
}

function safeStat(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch (e: any) {
    if (e && (e.code === "ENOENT" || e.code === "ELOOP")) return null;
    throw e;
  }
}
