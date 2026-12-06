// Bridges the recorder's durable delivery model (target +
// consent + credential, all under GMAN_HOME) into the capture pipeline's
// DeliveryConfig. Fail-closed for delivery, fail-open for capture: an external
// target requires explicit forwarding consent and a valid credential, otherwise
// delivery pauses with a typed reason while capture keeps running. The raw key is
// read at the last moment, handed only to the pipeline config, and never logged,
// printed, or persisted by this module.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { resolvePaths, DEFAULT_LIMITS, type GmanPaths } from "../../../gman-hooks/src/config.ts";
import { assertContainedNoFollow } from "../settings/atomic-write.ts";
import { DEFAULT_GATEWAY_URL, type DeliveryConfig, type ResolvedSink } from "../../../gman-hooks/src/config/runtime-config.ts";
import { checkUrl } from "../../../gman-hooks/src/delivery/sinks/postgres-sink.ts";
import { readSinksConfig, readEnvFile, type SinksConfig } from "./sinks-config.ts";
import type { TargetConfig } from "./state.ts";
import { nodeNamespace } from "../../../gman-hooks/src/ids.ts";
import { readDeliveryTarget } from "./state.ts";
import { resolveForwarding } from "../consent/forwarding.ts";
import { readStoredCredential, validateApiKeyShape, ENV_KEY } from "../auth/credentials.ts";
import { credentialIdOf } from "../../../gman-hooks/src/credentials/provider.ts";
import type { GmanLayout } from "../runtime/paths.ts";

/** The capture pipeline's path map, rooted at the recorder's managed home. */
export function capturePaths(L: GmanLayout): GmanPaths {
  return resolvePaths(L.root);
}

// Injectable uid seam for deterministic foreign-owner tests where CI cannot chown.
let _getuid: () => number = () => (typeof process.getuid === "function" ? process.getuid() : -1);
export function __setGetuidForTest(fn: (() => number) | null): void {
  _getuid = fn ?? (() => (typeof process.getuid === "function" ? process.getuid() : -1));
}

/**
 * Stable per-node namespace seed (root/node-seed, 0600) — same derivation the
 * pipeline uses. Descriptor-validated I/O: the read opens O_NOFOLLOW and checks
 * the fstat (regular, current owner, 0600) before trusting a byte; the create is
 * O_EXCL|O_NOFOLLOW — the path is never reopened after a predicate check. The
 * root must already exist and be validated (captureRootSafe).
 */
export function nodeNamespaceForRoot(root: string): string {
  const f = path.join(root, "node-seed");
  let seed: string | null = null;
  try {
    const fd = fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      const uid = _getuid();
      if (!st.isFile()) throw new Error(`node-seed is not a regular file: ${f}`);
      if (uid >= 0 && st.uid !== uid) throw new Error(`node-seed is not owned by the current user: ${f}`);
      if ((st.mode & 0o777) !== 0o600) throw new Error(`node-seed has unsafe mode: ${f}`);
      seed = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (e: any) {
    if (e?.code !== "ENOENT") throw e; // unsafe seed is an error, never silently regenerated
  }
  if (seed == null) {
    seed = randomBytes(16).toString("hex");
    const fd = fs.openSync(f, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, seed);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  return nodeNamespace(seed);
}

/**
 * True iff an existing managed root is safe to write capture state under: a real
 * (non-symlink) user-owned directory with no group/other access, whose capture
 * paths (journal dir, node-seed) resolve with the established no-follow walk. A
 * symlinked GMAN_HOME, a foreign owner, loose modes, or a symlinked component
 * all return false — the caller declines to capture rather than writing through
 * an unsafe root. An absent root also returns false.
 */
export function captureRootSafe(L: GmanLayout): boolean {
  try {
    const st = fs.lstatSync(L.root);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const uid = _getuid();
    const owned = (s: fs.Stats) => uid < 0 || s.uid === uid;
    if (!owned(st)) return false;
    if ((st.mode & 0o777) & 0o077) return false;
    // No symlinked component may sit between the root and the capture paths, and
    // each existing final component must be exactly what the capture writers
    // produce: node-seed a regular owned 0600 file; journal/ a real owned 0700
    // directory; every recognized journal segment (records.log and the rotated
    // records.log.nnnn files the writer appends to) a regular owned 0600 file.
    // Anything else — symlinked, foreign-owned, wrong type, loose mode —
    // declines capture. The writer's own O_NOFOLLOW descriptor validation backs
    // this predicate so it cannot be raced past.
    const seedSt = assertContainedNoFollow(path.join(L.root, "node-seed"), L.root);
    if (seedSt && (!seedSt.isFile() || !owned(seedSt) || (seedSt.mode & 0o777) !== 0o600)) return false;
    const journalDir = path.join(L.root, "journal");
    const jSt = assertContainedNoFollow(journalDir, L.root);
    if (jSt) {
      if (!jSt.isDirectory() || !owned(jSt) || (jSt.mode & 0o777) !== 0o700) return false;
      for (const name of fs.readdirSync(journalDir)) {
        if (name !== "records.log" && !/^records\.log\.\d{4}$/.test(name)) continue;
        const sSt = assertContainedNoFollow(path.join(journalDir, name), L.root); // throws on a symlinked segment
        if (sSt && (!sSt.isFile() || !owned(sSt) || (sSt.mode & 0o777) !== 0o600)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export const HOOK_PREFIX_BYTES = DEFAULT_LIMITS.hookPrefixBytes;

/**
 * Resolve the recorder's delivery posture into the pipeline's DeliveryConfig.
 *  - loopback target → ready against the loopback default (capture-local; the
 *    outbox retains anything a real receiver isn't there to take).
 *  - external target → ready only with forwarding consent and a valid credential;
 *    every other state is a typed pause. The credential resolution order matches
 *    resolveCredential exactly (env override first, then the enrolled file).
 */
export function resolveRecorderDelivery(L: GmanLayout, env: NodeJS.ProcessEnv): DeliveryConfig {
  const target = readDeliveryTarget(L);
  const sinks = readSinksConfig(L);
  if (sinks) return resolveSinks(L, env, target, sinks);
  if (target.kind === "loopback") return { status: "ready", target: { baseUrl: DEFAULT_GATEWAY_URL } };
  if (target.kind === "local") return { status: "ready", target: { baseUrl: DEFAULT_GATEWAY_URL }, sink: "local-file" };
  const cloud = resolveCloud(L, env, target.id);
  if ("reason" in cloud) return { status: "paused", reason: cloud.reason as any };
  // credentialId lets a 401/403 pause clear once a different key is enrolled;
  // cloudConsent carries the durable consent (env or file) through to the
  // worker's ingest gate, which on its own only reads the env flag.
  return { status: "ready", target: cloud.target, source: cloud.source, credentialId: cloud.credentialId, cloudConsent: true };
}

type Cloud = { target: { baseUrl: string; apiKey: string }; source: "env" | "file"; credentialId: string } | { reason: string };

/** An external gateway target is usable only with forwarding consent and a valid credential. */
function resolveCloud(L: GmanLayout, env: NodeJS.ProcessEnv, origin: string): Cloud {
  const fwd = resolveForwarding(L, env);
  if (!fwd.enabled) return { reason: "cloud_forwarding_disabled" };

  // Resolve the credential material exactly once and validate that same value —
  // the validated string is the delivered string. A changing env accessor or a
  // concurrently rewritten file can never produce a ready config carrying a
  // value that was not itself validated.
  const envVal = env[ENV_KEY]; // single read; never consulted again
  let key: string | null;
  let source: "env" | "file";
  if (envVal != null) {
    key = envVal;
    source = "env"; // an explicitly present override never falls back to the file
  } else {
    try {
      key = readStoredCredential(L);
    } catch {
      return { reason: "credential_provider_error" };
    }
    source = "file";
  }
  if (key == null || key === "") return { reason: "credential_missing" };
  try {
    validateApiKeyShape(key);
  } catch {
    return { reason: "credential_invalid_shape" };
  }
  return { target: { baseUrl: origin, apiKey: key }, source, credentialId: credentialIdOf(key) };
}

/**
 * Several sinks. Delivery as a whole is always ready: a sink that can't run
 * (no cloud credential, a missing connection string) is resolved as
 * "unavailable" with a typed reason, so its worker pauses visibly and the
 * other sinks keep delivering.
 */
function resolveSinks(L: GmanLayout, env: NodeJS.ProcessEnv, target: TargetConfig, cfg: SinksConfig): DeliveryConfig {
  let envFile: Map<string, string> | null = null;
  let envFileProblem: string | null = null;
  const secrets = () => {
    if (envFile === null && envFileProblem === null) {
      try {
        envFile = readEnvFile(L);
      } catch {
        envFileProblem = "env_file_unsafe";
      }
    }
    return envFile;
  };
  let cloud: Cloud | null = null;
  const resolved: ResolvedSink[] = cfg.sinks.map((s): ResolvedSink => {
    if (s.type === "file") return { id: s.id, type: "file" };
    if (s.type === "gateway") {
      if (target.kind !== "external") return { id: s.id, type: "unavailable", reason: "no_cloud_target" };
      cloud = resolveCloud(L, env, target.id);
      return "reason" in cloud ? { id: s.id, type: "unavailable", reason: cloud.reason } : { id: s.id, type: "gateway" };
    }
    const url = secrets()?.get(s.url_env);
    if (url == null) return { id: s.id, type: "unavailable", reason: envFileProblem ?? "postgres_url_missing" };
    if (!checkUrl(url).ok) return { id: s.id, type: "unavailable", reason: "postgres_url_invalid" };
    return { id: s.id, type: "postgres", url, schema: s.schema };
  });
  const c = cloud as Cloud | null;
  const ready = c && !("reason" in c) ? c : null;
  return {
    status: "ready",
    target: ready ? ready.target : { baseUrl: DEFAULT_GATEWAY_URL },
    ...(ready ? { source: ready.source, credentialId: ready.credentialId, cloudConsent: true } : {}),
    sinks: resolved,
    ...(cfg.legacy_sink ? { legacySink: cfg.legacy_sink } : {}),
  };
}

/** Secret-free one-line delivery description for CLI output. */
export function describeDelivery(d: DeliveryConfig): string {
  if (d.status === "paused") return `paused (${d.reason})`;
  if (d.sinks?.length) return `ready -> sinks: ${d.sinks.map((x) => (x.type === "unavailable" ? `${x.id} (unavailable: ${x.reason})` : x.id)).join(", ")}`;
  if (d.sink === "local-file") return "ready -> local sessions";
  const external = d.target.baseUrl !== DEFAULT_GATEWAY_URL;
  return `ready -> ${external ? d.target.baseUrl : "loopback"}${d.source ? ` (credential: ${d.source})` : ""}`;
}
