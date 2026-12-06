// Pure gman.health.v1 report builder.
//
// The builder maps durable, already-known facts into the contract's closed
// value space — every emitted value is from a closed enum/bucket, every code
// sits only on its legal state (rule (d) matrix), and nothing here reads the
// filesystem or the network: callers assemble facts, this module only shapes
// them. No raw ages, counts, paths, hostnames, or secrets ever appear.

export const HEALTH_SCHEMA = "gman.health.v1";
/** The envelope version this recorder speaks (mirrors the gateway's supported range). */
export const ENVELOPE_VERSION_SPOKEN = "0.5.0";

export type AgeBucket = "lt_1m" | "lt_10m" | "lt_1h" | "lt_1d" | "ge_1d" | "never";
export type CountBucket = "0" | "1_10" | "11_100" | "over_100";
export type DaemonStateV1 = "running" | "degraded" | "stopping" | "not_running";
export type VerdictValue = "compatible" | "incompatible" | "unknown";

/** Closed age bucketing; null/undefined (never observed) → "never". */
export function ageBucket(ms: number | null | undefined): AgeBucket {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "never";
  if (ms < 60_000) return "lt_1m";
  if (ms < 600_000) return "lt_10m";
  if (ms < 3_600_000) return "lt_1h";
  if (ms < 86_400_000) return "lt_1d";
  return "ge_1d";
}

/** Closed count bucketing; negative/non-finite (unknowable) → "0" is never fabricated: callers pass null → "0" only for a true zero. */
export function countBucket(n: number): CountBucket {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n <= 10) return "1_10";
  if (n <= 100) return "11_100";
  return "over_100";
}

// Closed code sets. The builder normalizes any
// internal reason outside these sets to "unknown" before emission.
const DAEMON_CODES = new Set(["receiver_bind_failed", "drain_error", "receiver_not_listening", "heartbeat_missing_port", "unknown"]);
const DELIVERY_CODES = new Set([
  "credential_missing",
  "credential_invalid_shape",
  "credential_file_unsafe_permissions",
  "credential_file_symlink",
  "credential_file_malformed",
  "credential_file_too_large",
  "credential_provider_error",
  "gateway_url_invalid",
  "gateway_url_insecure",
  "gateway_url_not_origin",
  "cloud_forwarding_disabled",
  "credential_rejected_401",
  "credential_rejected_403",
  "cloud_gate_blocked",
  "incompatible_activity_contract",
  "incompatible_envelope",
  "incompatible_health_contract",
  "unknown",
]);
const DELIVERY_INCOMPAT_CODES = new Set(["incompatible_activity_contract", "incompatible_envelope", "incompatible_health_contract"]);
const VERDICT_CODES = new Set(["activity_contract_unsupported", "envelope_unsupported", "health_unsupported", "unknown"]);

/** Map an internal daemon degraded-reason (possibly suffixed, e.g. "drain_error:msg") onto the closed set. */
export function daemonCode(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const base = reason.split(":", 1)[0];
  return DAEMON_CODES.has(base) ? base : "unknown";
}

/** Map an internal delivery pause reason onto the closed set. */
export function deliveryCode(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  return DELIVERY_CODES.has(reason) ? reason : "unknown";
}

export interface VerdictFact {
  verdict: VerdictValue;
  code?: string;
  /** Age of the verification evidence; null → never checked. */
  checkedAgeMs: number | null;
}

export interface HealthFacts {
  installationId: string;
  seq: number;
  recorderVersion: string;
  adapterId: string;
  adapterInterface: number;
  adapterHostVersionObserved: string;
  activityContract: string;
  envelopeVersion: string;
  daemon: { state: DaemonStateV1; code?: string; heartbeatAgeMs: number | null };
  capture: { journalOk: boolean | null; lastCaptureAgeMs: number | null };
  finality: { open: number; finalized24h: number; late: number };
  delivery: {
    mode: "local_only" | "external";
    state: "ready" | "paused" | "incompatible";
    code?: string;
    queueDepth: number;
    lastAckAgeMs: number | null;
  };
  compat: { activity: VerdictFact; envelope: VerdictFact; health: VerdictFact };
  final: false | "stopping" | "uninstalled";
}

export interface HealthReportV1 {
  schema: typeof HEALTH_SCHEMA;
  installation_id: string;
  seq: number;
  source: {
    recorder_version: string;
    adapter_id: string;
    adapter_interface: number;
    adapter_host_version_observed: string;
    activity_contract: string;
    envelope_version: string;
  };
  daemon: { state: DaemonStateV1; code?: string; heartbeat_age: AgeBucket };
  capture: { journal: "ok" | "unavailable" | "unknown"; last_capture_age: AgeBucket };
  finality: { open_bucket: CountBucket; finalized_24h_bucket: CountBucket; late_bucket: CountBucket };
  delivery: { mode: "local_only" | "external"; state: "ready" | "paused" | "incompatible"; code?: string; queue_depth_bucket: CountBucket; last_ack_age: AgeBucket };
  compat: { activity: VerdictWire; envelope: VerdictWire; health: VerdictWire };
  final: false | "stopping" | "uninstalled";
}
interface VerdictWire {
  verdict: VerdictValue;
  code?: string;
  checked_age: AgeBucket;
}

function verdictWire(v: VerdictFact, coordinateCode: string): VerdictWire {
  // Rule (d): a code rides only an incompatible verdict, and only its own
  // coordinate's code (or "unknown"). Anything else is dropped/normalized.
  const out: VerdictWire = { verdict: v.verdict, checked_age: ageBucket(v.checkedAgeMs) };
  if (v.verdict === "incompatible") {
    const code = v.code !== undefined && VERDICT_CODES.has(v.code) ? v.code : "unknown";
    out.code = code === coordinateCode || code === "unknown" ? code : "unknown";
  }
  return out;
}

/**
 * Pure closed-set builder. Emits only legal state↔code pairs:
 *  - daemon.code only on degraded/stopping/not_running;
 *  - delivery.code only on paused/incompatible, family-matched;
 *  - verdict codes only on incompatible, coordinate-matched.
 */
export function buildHealthReport(f: HealthFacts): HealthReportV1 {
  const dCodeRaw = f.daemon.state === "running" ? undefined : daemonCode(f.daemon.code);
  let delCode = f.delivery.state === "ready" ? undefined : deliveryCode(f.delivery.code);
  if (delCode !== undefined) {
    if (f.delivery.state === "incompatible" && !DELIVERY_INCOMPAT_CODES.has(delCode)) delCode = "unknown";
    if (f.delivery.state === "paused" && DELIVERY_INCOMPAT_CODES.has(delCode)) delCode = "unknown";
  }
  return {
    schema: HEALTH_SCHEMA,
    installation_id: f.installationId,
    seq: f.seq,
    source: {
      recorder_version: f.recorderVersion,
      adapter_id: f.adapterId,
      adapter_interface: f.adapterInterface,
      adapter_host_version_observed: f.adapterHostVersionObserved,
      activity_contract: f.activityContract,
      envelope_version: f.envelopeVersion,
    },
    daemon: {
      state: f.daemon.state,
      ...(dCodeRaw !== undefined ? { code: dCodeRaw } : {}),
      heartbeat_age: ageBucket(f.daemon.heartbeatAgeMs),
    },
    capture: {
      journal: f.capture.journalOk === true ? "ok" : f.capture.journalOk === false ? "unavailable" : "unknown",
      last_capture_age: ageBucket(f.capture.lastCaptureAgeMs),
    },
    finality: {
      open_bucket: countBucket(f.finality.open),
      finalized_24h_bucket: countBucket(f.finality.finalized24h),
      late_bucket: countBucket(f.finality.late),
    },
    delivery: {
      mode: f.delivery.mode,
      state: f.delivery.state,
      ...(delCode !== undefined ? { code: delCode } : {}),
      queue_depth_bucket: countBucket(f.delivery.queueDepth),
      last_ack_age: ageBucket(f.delivery.lastAckAgeMs),
    },
    compat: {
      activity: verdictWire(f.compat.activity, "activity_contract_unsupported"),
      envelope: verdictWire(f.compat.envelope, "envelope_unsupported"),
      health: verdictWire(f.compat.health, "health_unsupported"),
    },
    final: f.final,
  };
}
