// Per-sink state read from local files only (no network): config, each sink's
// worker pause, and its progress in the outbox. Used by `gman sinks list`,
// status and doctor, which must agree.
import fs from "node:fs";
import path from "node:path";
import type { GmanLayout } from "../runtime/paths.ts";
import { readSinksConfig, readEnvFile, type SinksConfig, type SinkSpec } from "./sinks-config.ts";
import { describeUrl } from "../../../gman-hooks/src/delivery/sinks/postgres-sink.ts";
import { workerStateFile } from "../../../gman-hooks/src/delivery/sinks/build.ts";
import { DurableOutbox } from "../../../gman-hooks/src/delivery/outbox.ts";

/** Fix line per typed pause reason; secret-free. */
export function sinkFix(inv: string, spec: SinkSpec, reason: string): string | undefined {
  const id = spec.id;
  if (reason === "postgres_schema_missing" || reason === "postgres_schema_outdated") return `${inv} sinks migrate ${id}`;
  if (reason === "postgres_auth_failed" || reason === "postgres_url_missing" || reason === "postgres_url_invalid" || reason === "postgres_database_missing")
    return `${inv} sinks remove ${id} && ${inv} sinks add postgres ${id}${spec.type === "postgres" && spec.schema !== "gman" ? ` --schema ${spec.schema}` : ""}   (re-enter the connection string)`;
  if (reason === "postgres_permission_denied") return `grant the sink's database user insert on ${spec.type === "postgres" ? spec.schema : "gman"}.activities, then: ${inv} delivery resume`;
  if (reason === "postgres_tls_failed") return `check the server's TLS certificate, or set sslmode in the connection string; then: ${inv} delivery resume`;
  if (reason === "env_file_unsafe") return `chmod 600 ~/.gman/.env (it must be a regular file you own), then: ${inv} restart`;
  if (reason === "no_cloud_target" || reason === "credential_missing" || reason === "cloud_forwarding_disabled") return `${inv} init --cloud`;
  if (reason.startsWith("credential_rejected")) return `${inv} auth login (with a valid key), then: ${inv} delivery resume`;
  return `${inv} delivery resume (after fixing the cause)`;
}

function readWorkerState(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Clear a persisted pause in one worker-state file. Returns the reason it had, if any. */
export function clearWorkerPause(file: string, only?: (reason: string) => boolean): string | null {
  const ws = readWorkerState(file);
  if (!ws?.paused) return null;
  if (only && !only(String(ws.pausedReason ?? ""))) return null;
  const next = { ...ws, paused: false };
  delete next.pausedReason;
  delete next.rejectedCredentialId;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return String(ws.pausedReason ?? "unknown");
}

export function describeSpec(spec: SinkSpec, env: Map<string, string> | null): string {
  if (spec.type === "file") return "local files (~/.gman/sessions)";
  if (spec.type === "gateway") return "GMAN cloud";
  const url = env?.get(spec.url_env);
  return `postgres ${url ? describeUrl(url) : `(no ${spec.url_env} in ~/.gman/.env)`} schema "${spec.schema}"`;
}

interface SinkRow {
  spec: SinkSpec;
  detail: string;
  paused: string | null;
  /** Latest retry reason while records are still pending for this sink. */
  retrying: { reason: string; atMs: number } | null;
  counts?: { pending: number; acked: number; quarantined: number; evicted: number };
  delivered: number;
}

/** Per-sink state from local files only (no network): config, worker pause, outbox progress. */
export function sinkRows(L: GmanLayout): { cfg: SinksConfig; rows: SinkRow[] } | null {
  const cfg = readSinksConfig(L);
  if (!cfg) return null;
  let env: Map<string, string> | null = null;
  try {
    env = readEnvFile(L);
  } catch {
    env = null;
  }
  let counts: Record<string, any> = {};
  try {
    counts = new DurableOutbox(path.join(L.root, "outbox"), { sinks: cfg.sinks.map((s) => s.id), legacySink: cfg.legacy_sink }).sinkCounts();
  } catch {
    counts = {};
  }
  const rows = cfg.sinks.map((spec) => {
    const ws = readWorkerState(workerStateFile(L.root, spec.id, cfg.legacy_sink));
    const retrying = !ws?.paused && ws?.lastRetryReason && counts[spec.id]?.pending ? { reason: String(ws.lastRetryReason), atMs: Number(ws.lastRetryMs ?? 0) } : null;
    return { spec, detail: describeSpec(spec, env), paused: ws?.paused ? String(ws.pausedReason ?? "unknown") : null, retrying, counts: counts[spec.id], delivered: Number(ws?.delivered ?? 0) };
  });
  return { cfg, rows };
}

