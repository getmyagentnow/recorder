// Binds the approved RotationOrchestrator to real durable
// state. ReceiverAdapter over state/otlp-secret.json (extended additively with
// extra_slots for dual-slot acceptance); SettingsAdapter over the hardened local
// settings write + transactional manifest ownership update. Traffic proof reads
// state/traffic.json, which the daemon writes only for authenticated and
// actually-ingested requests, bound to its token + bound port — auth-only probes
// can never advance it. Secrets never appear in the journal, manifest, or output.
import fs from "node:fs";
import path from "node:path";
import { safeWriteFileAtomic } from "./atomic-write.ts";
import { readOwnedFileIfExists } from "../runtime/secure-io.ts";
import { fingerprint, mergeLocalEnv, otelEnvBlock, otelKeyFingerprints, headerFingerprintFor } from "./secret-placement.ts";
import { resolveMainCheckoutSettings } from "./resolve-settings-path.ts";
import { assertUntrackedAndIgnored } from "./preflight.ts";
import { readManifest, writeManifest } from "../runtime/manifest.ts";
import { readReceiverPort } from "../runtime/receiver-config.ts";
import type { ReceiverAdapter, SettingsAdapter } from "./rotation.ts";
import type { GmanLayout } from "../runtime/paths.ts";

export class RotationAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RotationAdapterError";
  }
}

const slotsPath = (L: GmanLayout) => path.join(L.stateDir, "otlp-secret.json");
export const rotationJournalPath = (L: GmanLayout) => path.join(L.stateDir, "rotation-journal.json");
const trafficPath = (L: GmanLayout) => path.join(L.stateDir, "traffic.json");
const retiredPath = (L: GmanLayout) => path.join(L.stateDir, "rotation-retired.json");

/**
 * Secrets removed from the accepted set are preserved in protected 0600 state
 * (same class as the receiver secret file, never journaled or printed) until the
 * Exact revoked-secret 401 verification succeeds against a live receiver — a
 * random canary proves nothing about the specific retired credential. Scrubbed
 * (verified removal) only after that proof, or when no live receiver exists.
 */
export interface RetiredState {
  /** The rotation-attempt nonce this record is bound to (null = unbound legacy/tamper). */
  attempt: string | null;
  secrets: string[];
}
export function readRetiredState(L: GmanLayout): RetiredState | null {
  const raw = readOwnedFileIfExists(retiredPath(L), L.root, 0o600);
  if (raw == null) return null;
  try {
    const o = JSON.parse(raw.toString("utf8"));
    if (!Array.isArray(o?.secrets) || !o.secrets.every((s: unknown) => typeof s === "string" && s)) return { attempt: null, secrets: [] };
    return { attempt: typeof o.attempt === "string" && o.attempt ? o.attempt : null, secrets: o.secrets };
  } catch {
    return { attempt: null, secrets: [] };
  }
}
/** Verified + durable scrub: proven absent, then the state dir fsynced, so plaintext can never resurrect. */
export function scrubRetiredSecrets(L: GmanLayout): void {
  try {
    fs.unlinkSync(retiredPath(L));
  } catch {
    /* verified below */
  }
  if (fs.existsSync(retiredPath(L))) throw new RotationAdapterError(`retired-secret state could not be verifiably removed: ${retiredPath(L)}`);
  const dfd = fs.openSync(path.dirname(retiredPath(L)), "r");
  try {
    fs.fsyncSync(dfd);
  } catch {
    throw new RotationAdapterError(`retired-secret scrub is not durable (state dir fsync failed): ${path.dirname(retiredPath(L))}`);
  } finally {
    fs.closeSync(dfd);
  }
}
export function retiredStatePresent(L: GmanLayout): boolean {
  return fs.existsSync(retiredPath(L));
}

interface SlotStore {
  header_key: string;
  secret: string;
  extra_slots?: string[];
}

function readSlotStore(L: GmanLayout): SlotStore {
  const raw = readOwnedFileIfExists(slotsPath(L), L.root, 0o600);
  if (raw == null) throw new RotationAdapterError("no receiver secret state; install first");
  let o: any;
  try {
    o = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new RotationAdapterError("receiver secret state is corrupt");
  }
  if (typeof o?.secret !== "string" || !o.secret) throw new RotationAdapterError("receiver secret state schema invalid");
  if (o.extra_slots !== undefined && (!Array.isArray(o.extra_slots) || !o.extra_slots.every((s: unknown) => typeof s === "string" && s))) {
    throw new RotationAdapterError("receiver extra_slots schema invalid");
  }
  return o as SlotStore;
}
function writeSlotStore(L: GmanLayout, s: SlotStore): void {
  safeWriteFileAtomic(slotsPath(L), JSON.stringify(s, null, 2) + "\n", { mode: 0o600, trustedRoot: L.root });
}

/** The ordered accepted secret set (primary first). Used by the daemon at start. */
export function readAcceptedSecrets(L: GmanLayout): string[] {
  const s = readSlotStore(L);
  return [s.secret, ...(s.extra_slots ?? [])];
}

/**
 * Three-state slot-store read for authority decisions. Only a verified ENOENT is
 * `absent`; anything unreadable, unsafe, or schema-invalid is `unsafe_or_corrupt`
 * — never treated as absence (an enrolled manifest with a broken slot store is
 * authority drift that must fail closed, not a "first install").
 */
export function readSlotStoreState(L: GmanLayout): { state: "absent" } | { state: "present"; secrets: string[] } | { state: "unsafe_or_corrupt"; error: string } {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(slotsPath(L), L.root, 0o600);
  } catch (e: any) {
    return { state: "unsafe_or_corrupt", error: e?.message ?? String(e) };
  }
  if (raw == null) return { state: "absent" };
  // Read-once: the authority decision validates the exact bytes already read —
  // never a second read of the path that could observe a different file.
  let o: any;
  try {
    o = JSON.parse(raw.toString("utf8"));
  } catch {
    return { state: "unsafe_or_corrupt", error: "slot store is not valid JSON" };
  }
  if (typeof o?.secret !== "string" || !o.secret) return { state: "unsafe_or_corrupt", error: "slot store schema invalid" };
  if (o.extra_slots !== undefined && (!Array.isArray(o.extra_slots) || !o.extra_slots.every((s: unknown) => typeof s === "string" && s))) {
    return { state: "unsafe_or_corrupt", error: "slot store extra_slots invalid" };
  }
  return { state: "present", secrets: [o.secret, ...(o.extra_slots ?? [])] };
}

export interface TrafficState {
  daemon_token?: string;
  receiver_port?: number;
  watermark: number;
  by_fp: Record<string, number>;
}
/** Read the daemon-written ingest-proof state (absent → zero watermark, no proof). */
export function readTraffic(L: GmanLayout): TrafficState {
  const raw = readOwnedFileIfExists(trafficPath(L), L.root, 0o600);
  if (raw == null) return { watermark: 0, by_fp: {} };
  try {
    const o = JSON.parse(raw.toString("utf8"));
    return { daemon_token: o.daemon_token, receiver_port: o.receiver_port, watermark: Number.isInteger(o.watermark) ? o.watermark : 0, by_fp: o.by_fp && typeof o.by_fp === "object" ? o.by_fp : {} };
  } catch {
    return { watermark: 0, by_fp: {} };
  }
}

export interface CurrentDaemonBinding {
  token: string;
  receiverPort: number;
}

/**
 * ReceiverAdapter over the durable slot store. Traffic proof is bound to the
 * current daemon: an observation only counts when traffic.json carries the
 * current daemon token and its bound receiver port — a stale observation from a
 * previous daemon/port/secret configuration can never satisfy the proof.
 */
export function makeReceiverAdapter(L: GmanLayout, currentDaemon: () => CurrentDaemonBinding | null): ReceiverAdapter {
  return {
    activeSlotFingerprints(): string[] {
      return readAcceptedSecrets(L).map(fingerprint);
    },
    secretForFingerprint(fpv: string): string | null {
      return readAcceptedSecrets(L).find((s) => fingerprint(s) === fpv) ?? null;
    },
    addSlot(secret: string): void {
      const s = readSlotStore(L);
      const accepted = [s.secret, ...(s.extra_slots ?? [])];
      if (accepted.includes(secret)) return; // idempotent
      writeSlotStore(L, { ...s, extra_slots: [...(s.extra_slots ?? []), secret] });
    },
    setSlots(secrets: string[], attempt?: string): void {
      if (secrets.length === 0) throw new RotationAdapterError("refusing to set an empty accepted-slot set");
      const s = readSlotStore(L);
      // Preserve any secret this narrowing removes — bound to the rotation
      // attempt — so the exact revoked credential can be verified 401 against
      // the restarted live receiver before rotation authority is cleared. An
      // unbound or attempt-mismatched record can never satisfy that proof.
      const current = [s.secret, ...(s.extra_slots ?? [])];
      const removed = current.filter((sec) => !secrets.includes(sec));
      if (removed.length) safeWriteFileAtomic(retiredPath(L), JSON.stringify({ attempt: attempt ?? null, secrets: removed }, null, 2) + "\n", { mode: 0o600, trustedRoot: L.root });
      const [primary, ...extra] = secrets;
      writeSlotStore(L, { header_key: s.header_key, secret: primary, ...(extra.length ? { extra_slots: extra } : {}) });
    },
    trafficWatermark(): number {
      return readTraffic(L).watermark;
    },
    trafficProvenForFingerprint(fpv: string, sinceWatermark: number): boolean {
      const t = readTraffic(L);
      const d = currentDaemon();
      if (!d) return false; // proof requires a running daemon (current-daemon binding)
      if (t.daemon_token !== d.token || t.receiver_port !== d.receiverPort) return false;
      const at = t.by_fp[fpv];
      return Number.isInteger(at) && at > sinceWatermark;
    },
  };
}

/**
 * SettingsAdapter over the hardened local-settings write. writeHeader rewrites
 * the complete GMAN env block for the new secret (same endpoint keys, recorded
 * port), atomically at 0600 with the untracked+ignored gate, and updates the
 * manifest ownership (header_fingerprint + per-key otel_keys) in the same step —
 * rotation ownership changes are transactional under the caller's writer lock.
 */
export function makeSettingsAdapter(L: GmanLayout, cwd: string, opts: { __failBeforeHeader?: boolean } = {}): SettingsAdapter {
  const r = resolveMainCheckoutSettings(cwd);
  return {
    writeHeader(secret: string): void {
      const m = readManifest(L.manifestPath);
      if (!m?.settings) throw new RotationAdapterError("no enrolled settings; install first");
      const port = readReceiverPort(L) ?? undefined;
      // Manifest first, header second. Rotation recovery decides whether the
      // header switch completed by reading the header; with this order a crash
      // between the two writes leaves the header on the old secret, so recovery
      // re-runs writeHeader (both writes are idempotent) and the pair always
      // re-converges. Header-first would let recovery skip the rerun and leave
      // the manifest permanently describing the old secret.
      writeManifest(L.manifestPath, {
        ...m,
        settings: { ...m.settings, header_fingerprint: headerFingerprintFor(secret), otel_keys: otelKeyFingerprints(otelEnvBlock(secret, port)) },
      });
      if (opts.__failBeforeHeader) throw new RotationAdapterError("injected failure between the manifest and header writes");
      const raw = readOwnedFileIfExists(r.settingsLocalPath, r.mainWorktreeRoot, 0o600);
      const prior = raw ? raw.toString("utf8") : null;
      safeWriteFileAtomic(r.settingsLocalPath, mergeLocalEnv(prior, secret, port), {
        mode: 0o600,
        requireExistingMode: 0o600,
        trustedRoot: r.mainWorktreeRoot,
        __beforeRename: () => assertUntrackedAndIgnored(r.settingsLocalPath, r.mainWorktreeRoot),
      });
    },
    readHeaderFingerprint(): string | null {
      // The rotation contract compares secret fingerprints (the slot identity),
      // so this returns the fingerprint of the secret the header carries — not
      // of the whole "x-gman-local-secret=..." header value.
      const raw = readOwnedFileIfExists(r.settingsLocalPath, r.mainWorktreeRoot, 0o600);
      if (raw == null) return null;
      try {
        const doc = JSON.parse(raw.toString("utf8"));
        const hv = doc?.env?.OTEL_EXPORTER_OTLP_HEADERS;
        if (typeof hv !== "string" || !hv.startsWith("x-gman-local-secret=")) return null;
        return fingerprint(hv.slice("x-gman-local-secret=".length));
      } catch {
        return null;
      }
    },
  };
}
