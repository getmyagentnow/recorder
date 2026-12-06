// Per-coordinate gateway-compat verdict cache + probe
//.
//
// Storage: one hardened authority file per coordinate
// (<root>/state/compat-<coordinate>.json, 0600, written atomically). Each
// record is complete — origin, own value, recorder_version, verdict, code,
// checked_at_ms — so a write is never a read-modify-write: the daemon
// recording a health verdict and `doctor --probe` recording all three can
// never clobber each other's coordinate evidence (same-coordinate writes are
// last-writer-wins, which is correct: each record is complete evidence).
//
// Trust: a record is used only when the full schema validates — closed
// verdict set, per-coordinate closed code set, finite positive timestamp,
// bounded strings — and the full key (origin, own value, recorder_version)
// matches the reader's. Anything else reads as no evidence (unknown), never a
// runtime fact. Writing under a new key removes other-coordinate records
// still keyed to an old configuration, so no stale key survives an upgrade.
import fs from "node:fs";
import path from "node:path";
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists, lstatSafe } from "../runtime/secure-io.ts";
import type { GmanLayout } from "../runtime/paths.ts";
import type { VerdictFact, VerdictValue } from "./report.ts";

export type Coordinate = "activity" | "envelope" | "health";
export const COORDINATES: readonly Coordinate[] = ["activity", "envelope", "health"] as const;

export interface CompatKey {
  origin: string;
  recorderVersion: string;
  /** Own value per coordinate (activity contract / envelope version / health schema). */
  own: Record<Coordinate, string>;
}

const VERDICTS = new Set<string>(["compatible", "incompatible", "unknown"]);
const CODES: Record<Coordinate, Set<string>> = {
  activity: new Set(["activity_contract_unsupported", "unknown"]),
  envelope: new Set(["envelope_unsupported", "unknown"]),
  health: new Set(["health_unsupported", "unknown"]),
};
const MAX_STR = 200;

interface CompatRecord {
  version: 1;
  coordinate: Coordinate;
  origin: string;
  recorder_version: string;
  own: string;
  verdict: VerdictValue;
  code?: string;
  checked_at_ms: number;
}

const recordPath = (L: GmanLayout, coord: Coordinate): string => path.join(L.stateDir, `compat-${coord}.json`);

const boundedStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_STR;

/** Complete schema + closed-value validation; anything less is no evidence. */
function readRecord(L: GmanLayout, coord: Coordinate): CompatRecord | null {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(recordPath(L, coord), L.root, 0o600);
  } catch {
    return null; // unsafe file is never trusted
  }
  if (raw == null) return null;
  let o: any;
  try {
    o = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  if (o.version !== 1 || o.coordinate !== coord) return null;
  if (!boundedStr(o.origin) || !boundedStr(o.recorder_version) || !boundedStr(o.own)) return null;
  if (typeof o.verdict !== "string" || !VERDICTS.has(o.verdict)) return null;
  if (o.code !== undefined && (typeof o.code !== "string" || !CODES[coord].has(o.code))) return null;
  if (o.code !== undefined && o.verdict !== "incompatible") return null; // rule (d): codes ride incompatible only
  if (typeof o.checked_at_ms !== "number" || !Number.isFinite(o.checked_at_ms) || o.checked_at_ms <= 0 || !Number.isInteger(o.checked_at_ms)) return null;
  return o as CompatRecord;
}

/** Read one coordinate's verdict under the full key; any key mismatch → unknown/never. */
export function readVerdict(L: GmanLayout, key: CompatKey, coord: Coordinate, nowMs: number): VerdictFact {
  const r = readRecord(L, coord);
  if (!r) return { verdict: "unknown", checkedAgeMs: null };
  if (r.origin !== key.origin || r.recorder_version !== key.recorderVersion || r.own !== key.own[coord]) {
    return { verdict: "unknown", checkedAgeMs: null };
  }
  const fact: VerdictFact = { verdict: r.verdict, checkedAgeMs: Math.max(0, nowMs - r.checked_at_ms) };
  if (r.code !== undefined) fact.code = r.code;
  return fact;
}

/**
 * Record verdicts for some coordinates under the full key. Each record is a
 * Complete, independently-written file (atomic rename) — never a merge of a
 * previously read state. Other coordinates' records that carry a different
 * key are removed so no verdict for a configuration that no longer exists
 * survives a key change.
 */
export function recordVerdicts(L: GmanLayout, key: CompatKey, updates: Partial<Record<Coordinate, { verdict: VerdictValue; code?: string }>>, nowMs: number): void {
  for (const coord of COORDINATES) {
    const u = updates[coord];
    if (!u) continue;
    const rec: CompatRecord = {
      version: 1,
      coordinate: coord,
      origin: key.origin,
      recorder_version: key.recorderVersion,
      own: key.own[coord],
      verdict: u.verdict,
      ...(u.code !== undefined ? { code: u.code } : {}),
      checked_at_ms: Math.max(1, Math.floor(nowMs)),
    };
    safeWriteFileAtomic(recordPath(L, coord), JSON.stringify(rec, null, 2) + "\n", { mode: 0o600, trustedRoot: L.root });
  }
  // Key-change invalidation: drop untouched records still keyed to an old
  // origin/own/recorder_version — stale-key evidence never outlives the
  // configuration it described.
  for (const coord of COORDINATES) {
    if (updates[coord]) continue;
    const r = readRecord(L, coord);
    if (!r) continue;
    if (r.origin !== key.origin || r.recorder_version !== key.recorderVersion || r.own !== key.own[coord]) {
      const p = recordPath(L, coord);
      try {
        if (lstatSafe(p)) fs.unlinkSync(p);
      } catch {
        /* an unremovable stale record still fails key validation on read */
      }
    }
  }
}

export type ProbeOutcome =
  | { ok: true; verdicts: Record<Coordinate, { verdict: VerdictValue; code?: string }> }
  | { ok: false; kind: "credential_rejected"; status: 401 | 403 }
  | { ok: false; kind: "unreachable"; error: string };

export type ProbeFetcher = (url: string, headers: Record<string, string>) => Promise<{ status: number; body: string }>;

const defaultProbeFetcher: ProbeFetcher = async (url, headers) => {
  const http = await import("node:http");
  const https = await import("node:https");
  const u = new URL(url);
  const mod = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(u, { method: "GET", headers: { ...headers, connection: "close" }, agent: false, timeout: 5000 }, (res) => {
      let body = "";
      let n = 0;
      res.on("data", (c: Buffer) => {
        n += c.length;
        if (n <= 64 * 1024) body += c.toString("utf8");
        else res.destroy(); // bounded read; a truncated body parses as no-advertisement (unknown)
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("close", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("timeout", () => req.destroy(new Error("probe timed out")));
    req.on("error", reject);
    req.end();
  });
};

/**
 * Probe the gateway's advertised coordinate support and derive per-coordinate
 * verdicts. Missing `supported` (older gateway) → unknown for every
 * coordinate; a coordinate absent from `supported` → unknown for it too (the
 * gateway may simply not have that capability enabled — only a typed
 * rejection proves incompatible). 401/403 is credential evidence, not
 * coordinate evidence: reported as its own outcome.
 */
export async function probeGateway(origin: string, apiKey: string, own: Record<Coordinate, string>, fetcher: ProbeFetcher = defaultProbeFetcher): Promise<ProbeOutcome> {
  let res: { status: number; body: string };
  try {
    res = await fetcher(`${origin}/v1/dev/ingest/probe`, { authorization: `Bearer ${apiKey}` });
  } catch (e: any) {
    return { ok: false, kind: "unreachable", error: String(e?.message ?? e) };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, kind: "credential_rejected", status: res.status };
  if (res.status < 200 || res.status >= 300) return { ok: false, kind: "unreachable", error: `probe http_${res.status}` };
  let supported: any = undefined;
  try {
    supported = JSON.parse(res.body)?.supported;
  } catch {
    /* unparseable → no advertisement */
  }
  const verdictFor = (coord: Coordinate, incompatCode: string): { verdict: VerdictValue; code?: string } => {
    if (!supported || typeof supported !== "object") return { verdict: "unknown" }; // rollout rule: never incompatible
    const list = supported[coord];
    if (!Array.isArray(list)) return { verdict: "unknown" }; // capability not advertised → unknown
    return list.includes(own[coord]) ? { verdict: "compatible" } : { verdict: "incompatible", code: incompatCode };
  };
  return {
    ok: true,
    verdicts: {
      activity: verdictFor("activity", "activity_contract_unsupported"),
      envelope: verdictFor("envelope", "envelope_unsupported"),
      health: verdictFor("health", "health_unsupported"),
    },
  };
}
