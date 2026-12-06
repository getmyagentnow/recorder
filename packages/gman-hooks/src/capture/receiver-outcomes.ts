// Durable counters for telemetry the receiver refused for good or asked the exporter to resend.
//
// Written by the daemon to <root>/state/telemetry-outcomes.json only when something goes wrong, so the normal path
// costs nothing; `gman doctor` reads it. Counts are cumulative for the install and never reset, so a loss can't
// disappear between two looks.
import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import type { ReceiverOutcome } from "./otlp-receiver";

export interface OutcomeCount {
  requests: number;
  records: number;
  first_ms: number;
  last_ms: number;
}

export interface TelemetryOutcomes {
  v: 1;
  /** Refused for good, by reason. */
  lost: Record<string, OutcomeCount>;
  /** Answered 503 so the exporter sends again, by reason. */
  retried: Record<string, OutcomeCount>;
}

export const telemetryOutcomesPath = (root: string): string => path.join(root, "state", "telemetry-outcomes.json");

/** Read the counters; absent, unreadable, foreign-owned or loosely permissioned files read as empty. */
export function readTelemetryOutcomes(root: string): TelemetryOutcomes {
  const empty: TelemetryOutcomes = { v: 1, lost: {}, retried: {} };
  let fd: number;
  try {
    fd = fs.openSync(telemetryOutcomesPath(root), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return empty;
  }
  try {
    const st = fs.fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (!st.isFile() || (uid >= 0 && st.uid !== uid) || (st.mode & 0o777) !== 0o600) return empty;
    const v = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (v?.v !== 1 || typeof v.lost !== "object" || typeof v.retried !== "object") return empty;
    return v as TelemetryOutcomes;
  } catch {
    return empty;
  } finally {
    fs.closeSync(fd);
  }
}

/** Add one outcome. Best effort: a failure to record never affects the request it describes. */
export function recordTelemetryOutcome(root: string, o: ReceiverOutcome, nowMs: number): void {
  try {
    const cur = readTelemetryOutcomes(root);
    const bucket = o.outcome === "lost" ? cur.lost : cur.retried;
    const key = `${o.kind}:${o.reason}`;
    const c = bucket[key] ?? { requests: 0, records: 0, first_ms: nowMs, last_ms: nowMs };
    c.requests += 1;
    c.records += o.outcome === "lost" ? (o.records ?? 0) : 0;
    c.last_ms = nowMs;
    bucket[key] = c;
    const p = telemetryOutcomesPath(root);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const tmp = `${p}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(cur));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, p);
  } catch {
    /* counters are best effort */
  }
}
