// Paths, limits, and the cloud-delivery feature gate. Everything is overridable
// so tests never touch a real home dir or a real gateway.

import os from "os";
import path from "path";

export interface GmanPaths {
  root: string; // ~/.gman
  journal: string; // <root>/journal/records.log (single global journal)
  journalCursor: string; // <root>/journal/cursor.json (delivery cursor — A1)
  finalityState: string; // <root>/state/finality.json (rebuildable snapshot — A1)
  rawStore: string; // <root>/raw
  sessionMap: string; // <root>/state/sessions.json
  queue: string; // <root>/queue/pending.ndjson
  credentials: string; // <root>/credentials.json (0600 fallback)
  manifest: string; // <root>/install-manifest.json (no secret)
}

export function resolvePaths(root?: string): GmanPaths {
  const base = root ?? path.join(os.homedir(), ".gman");
  return {
    root: base,
    journal: path.join(base, "journal", "records.log"),
    journalCursor: path.join(base, "journal", "cursor.json"),
    finalityState: path.join(base, "state", "finality.json"),
    rawStore: path.join(base, "raw"),
    sessionMap: path.join(base, "state", "sessions.json"),
    queue: path.join(base, "queue", "pending.ndjson"),
    credentials: path.join(base, "credentials.json"),
    manifest: path.join(base, "install-manifest.json"),
  };
}

export interface Limits {
  /** Max bytes the hook retains from stdin; larger is truncated w/ marker. */
  hookPrefixBytes: number;
  /** Absolute ceiling on a single framed journal record. */
  maxFrameBytes: number;
  /** Loopback OTLP receiver caps. */
  otlpMaxCompressedBytes: number;
  otlpMaxDecompressedBytes: number;
  /** Delivery queue eviction caps. */
  queueMaxBytes: number;
  queueMaxAgeMs: number;
  /** Raw store retention: 24h default. */
  rawMaxAgeMs: number;
  rawMaxBytes: number;
  /** Sealed journal-segment retention (must be >> hard-timeout; default 24h). */
  journalSegMaxAgeMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  hookPrefixBytes: 64 * 1024,
  maxFrameBytes: 256 * 1024,
  otlpMaxCompressedBytes: 4 * 1024 * 1024,
  otlpMaxDecompressedBytes: 32 * 1024 * 1024,
  queueMaxBytes: 64 * 1024 * 1024,
  queueMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  rawMaxAgeMs: 24 * 60 * 60 * 1000,
  rawMaxBytes: 256 * 1024 * 1024,
  journalSegMaxAgeMs: 24 * 60 * 60 * 1000,
};

/**
 * Cloud-delivery gate. Forwarding to an external target is off by default. This env
 * flag enables it; a caller can also pass durable consent through the runtime
 * config (`cloudConsent`), which is how the recorder's consent file reaches it.
 */
export function cloudForwardingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GMAN_ENABLE_CLOUD_FORWARDING === "1";
}

/** Opt-in: send plain repository and branch names to sinks off this machine (default: keyed ids only). */
export function plainRepoNamesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GMAN_PLAIN_REPO_NAMES === "1";
}
