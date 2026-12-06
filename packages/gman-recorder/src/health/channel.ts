// The daemon's health-reporting channel
//.
//
// Posts gman.health.v1 reports to the configured external gateway on the same
// credential as event delivery: an immediate report at start, a report on any
// salient transition, a forced report every cadence window, and a best-effort
// final assertion on graceful stop/uninstall. Sequence numbers come from the
// durable allocator (gaps legal, reuse impossible).
//
// Failure scoping is the contract's, exactly:
//   - 401/403 anywhere is credential evidence → pauses both authenticated
//     channels (this one and the event worker), queues retained.
//   - 409 health_unsupported is health-coordinate evidence → pauses this
//     channel only; event delivery continues.
//   - The event worker's incompatible_activity/envelope pauses do not pause
//     this channel (they are the other coordinates' evidence) — but its
//     credential pauses do.
// Everything here is fail-open for capture: no health failure ever throws
// into the daemon loop.
import http from "node:http";
import https from "node:https";
import { readInstallationId, allocateSeq } from "./identity.ts";
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists } from "../runtime/secure-io.ts";
import { buildHealthReport, ENVELOPE_VERSION_SPOKEN, HEALTH_SCHEMA, type DaemonStateV1, type HealthFacts, type HealthReportV1 } from "./report.ts";
import { readVerdict, recordVerdicts, type CompatKey } from "./compat.ts";
import { readDeliveryTarget } from "../delivery/state.ts";
import { resolveRecorderDelivery } from "../delivery/bridge.ts";
import { RECORDER_VERSION } from "../cli/version.ts";
import fs from "node:fs";
import path from "node:path";
import type { GmanLayout } from "../runtime/paths.ts";
import type { AgentAdapter } from "../adapter/registry.ts";

const CREDENTIAL_REASONS = new Set(["credential_rejected_401", "credential_rejected_403"]);

export type HealthPostFetcher = (url: string, apiKey: string, body: string, timeoutMs: number) => Promise<{ status: number; body: string }>;

const defaultPostFetcher: HealthPostFetcher = (urlStr, apiKey, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(
      u,
      { method: "POST", agent: false, timeout: timeoutMs, headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, connection: "close" } },
      (res) => {
        let out = "";
        let n = 0;
        res.on("data", (c: Buffer) => {
          n += c.length;
          if (n <= 16 * 1024) out += c.toString("utf8");
          else res.destroy();
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out }));
        res.on("close", () => resolve({ status: res.statusCode ?? 0, body: out }));
      }
    );
    req.on("timeout", () => req.destroy(new Error("health post timed out")));
    req.on("error", reject);
    req.end(body);
  });

/** Minimal view of the live daemon the channel reads facts from (test-injectable). */
export interface DaemonFactsSource {
  daemonState(): { state: DaemonStateV1; code?: string };
  /**
   * Finality facts. `finalized` is either the cumulative emitted-set total
   * (kind "total" — the channel converts it into an actually time-bounded
   * 24-hour observation via its sample window) or an already-windowed value
   * (kind "window24h" — e.g. from a durable final snapshot). A lifetime total
   * is never emitted as the 24-hour bucket.
   */
  finality(): { open: number; late: number; finalized: { kind: "total"; value: number } | { kind: "window24h"; value: number } };
  queueDepth(): number;
  lastAckMs(): number | undefined;
  workerPausedReason(): string | undefined;
  pauseWorker(reason: string): void;
  /** A validated capture-writability observation: true/false evidence, null when none exists. */
  journalOk(): boolean | null;
}

/**
 * Evidence-based capture-writability observation: the capture root is safe
 * And the journal directory is writable and an existing journal segment can
 * actually be opened for append (O_NOFOLLOW). Returns null (no evidence)
 * when the journal directory does not exist yet — never a fabricated ok.
 */
export function journalWritable(L: GmanLayout, rootSafe: () => boolean): boolean | null {
  try {
    if (!rootSafe()) return false;
    const st = fs.lstatSync(L.journalDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    fs.accessSync(L.journalDir, fs.constants.W_OK | fs.constants.X_OK);
    const seg = path.join(L.journalDir, "records.log");
    try {
      const fd = fs.openSync(seg, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
      try {
        // Validate the opened descriptor, same guard as the real append
        // writer: a pathname replacement between the root walk and the open
        // (regular→fifo/foreign/loose-mode swap) must never yield a false ok.
        const st = fs.fstatSync(fd);
        const uid = typeof process.getuid === "function" ? process.getuid() : -1;
        if (!st.isFile()) return false;
        if (uid >= 0 && st.uid !== uid) return false;
        if ((st.mode & 0o777) !== 0o600) return false;
      } finally {
        fs.closeSync(fd);
      }
    } catch (e: any) {
      if (e?.code !== "ENOENT") return false; // present but unopenable = NOT writable
    }
    return true;
  } catch (e: any) {
    return e?.code === "ENOENT" ? null : false; // no journal dir yet → no evidence
  }
}

export interface HealthChannelConfig {
  L: GmanLayout;
  env: NodeJS.ProcessEnv;
  adapter: AgentAdapter;
  source: DaemonFactsSource;
  fetcher?: HealthPostFetcher;
  now?: () => number;
  /** Transition-check period (ms). Default 30s. */
  tickMs?: number;
  /** Forced-report cadence (ms). Default 5min. */
  cadenceMs?: number;
}

export type ChannelState = { state: "posting" } | { state: "idle"; reason: string } | { state: "paused"; reason: string };

// ---------------------------------------------------------------------------
// Durable final-facts snapshot. The live channel persists the exact
// measurement facts it truthfully observed at every successful post and at
// graceful stop; the uninstall final consumes them only while fresh. When no
// fresh snapshot exists, the uninstall final is skipped — non-durable
// observations (late records, the 24h finalization window, the worker's live
// pause state) are never reconstructed or defaulted.
// ---------------------------------------------------------------------------

export const FINAL_SNAPSHOT_MAX_AGE_MS = 3_600_000; // 1 hour: uninstall stops the daemon first, so the stop-path snapshot is seconds old

export interface FinalFactsSnapshot {
  version: 1;
  observed_at_ms: number;
  open: number;
  finalized_24h: number;
  late: number;
  queue_depth: number;
  last_ack_ms?: number;
  worker_reason?: string;
}

const finalSnapshotPath = (L: GmanLayout): string => path.join(L.stateDir, "health-final-facts.json");

// Safe integers only: Number.isInteger(2**53) is true, but 2**53 is not an
// exactly-representable count — nothing here may trust or emit one.
const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Validated snapshot read: anything malformed, out-of-shape, or unsafe is no evidence. */
export function readFinalFactsSnapshot(L: GmanLayout): FinalFactsSnapshot | null {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(finalSnapshotPath(L), L.root, 0o600);
  } catch {
    return null;
  }
  if (raw == null) return null;
  let o: any;
  try {
    o = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o) || o.version !== 1) return null;
  if (!nonNegInt(o.observed_at_ms) || o.observed_at_ms === 0) return null;
  if (!nonNegInt(o.open) || !nonNegInt(o.finalized_24h) || !nonNegInt(o.late) || !nonNegInt(o.queue_depth)) return null;
  if (o.last_ack_ms !== undefined && !nonNegInt(o.last_ack_ms)) return null;
  if (o.worker_reason !== undefined && (typeof o.worker_reason !== "string" || o.worker_reason.length === 0 || o.worker_reason.length > 64)) return null;
  if (o.last_ack_ms !== undefined && o.last_ack_ms > o.observed_at_ms) return null; // an ack cannot postdate the observation
  return o as FinalFactsSnapshot;
}

/** Bounded freshness: a snapshot is usable iff 0 <= now - observed_at <= MAX_AGE — a future-dated snapshot is never fresh. */
export function finalSnapshotUsable(snap: FinalFactsSnapshot, nowMs: number): boolean {
  const age = nowMs - snap.observed_at_ms;
  return age >= 0 && age <= FINAL_SNAPSHOT_MAX_AGE_MS;
}

// ---------------------------------------------------------------------------
// Durable trailing-24h finalization evidence. The wire field finalized_24h is
// an unqualified count, so it must be provable across restarts: the channel
// maintains hour-addressed rolling counters (state/finalized-window.json,
// 0600, atomic) — each observation attributes the growth of the cumulative
// emitted-set total to the hour containing the prior observation (the
// earliest the growth could have occurred), and the emitted value is the sum
// of buckets fully inside the trailing 24 hours. Buckets survive restart, so
// a daemon restart never re-reports 0 against real preceding-24h activity.
// The measurement never overcounts: a partially-expired bucket is excluded,
// earliest-hour attribution means timing uncertainty can only expire a count
// early, and the granularity undercount is bounded by one hour. Corrupt or
// unsafe window authority is retained untouched while reporting idles with a
// typed reason — evidence never restarts on its own; only an absent file
// (operator-removed) begins a fresh history, and a first-ever observation
// attributes nothing (at first install there is no history to claim).
// ---------------------------------------------------------------------------

const HOUR_MS = 3_600_000;
const WINDOW_MS = 24 * HOUR_MS;
const finalizedWindowPath = (L: GmanLayout): string => path.join(L.stateDir, "finalized-window.json");

interface FinalizedWindowFile {
  version: 1;
  last_total: number;
  /** When the total was last observed — bounds how precisely a delta can be time-attributed. */
  last_observed_at_ms: number;
  buckets: Record<string, number>; // hour-start epoch ms (string key) → finalizations attributed to that hour
}

type WindowRead = { state: "absent" } | { state: "valid"; file: FinalizedWindowFile } | { state: "unsafe_or_corrupt" };

/** Three-state window authority read: corrupt/unsafe is its own state, never collapsed into absence. */
function readFinalizedWindow(L: GmanLayout): WindowRead {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(finalizedWindowPath(L), L.root, 0o600);
  } catch {
    return { state: "unsafe_or_corrupt" };
  }
  if (raw == null) return { state: "absent" };
  let o: any;
  try {
    o = JSON.parse(raw.toString("utf8"));
  } catch {
    return { state: "unsafe_or_corrupt" };
  }
  const bad = { state: "unsafe_or_corrupt" as const };
  if (!o || typeof o !== "object" || Array.isArray(o) || o.version !== 1) return bad;
  if (!nonNegInt(o.last_total)) return bad;
  if (!nonNegInt(o.last_observed_at_ms) || o.last_observed_at_ms === 0) return bad;
  if (!o.buckets || typeof o.buckets !== "object" || Array.isArray(o.buckets)) return bad;
  const entries = Object.entries(o.buckets);
  if (entries.length > 26) return bad; // hard cap: 24h + slack — anything larger is not ours
  // Cross-field integrity: individually-valid fields must also be mutually
  // possible, or the file is impossible evidence, not authority.
  const lastHour = Math.floor(o.last_observed_at_ms / HOUR_MS) * HOUR_MS;
  let attributed = 0;
  for (const [k, v] of entries) {
    const key = Number(k);
    if (!Number.isSafeInteger(key) || key < 0 || key % HOUR_MS !== 0) return bad;
    if (key > lastHour) return bad; // no bucket may postdate the recorded observation's hour
    if (!nonNegInt(v)) return bad;
    attributed += v as number;
    if (attributed > o.last_total) return bad; // more attributed than was ever counted
  }
  return { state: "valid", file: o as FinalizedWindowFile };
}

export type FinalizedObservation = { state: "ok"; finalized24h: number } | { state: "unavailable" };

/**
 * Observe the cumulative finalized total against the durable hour-bucket
 * evidence and return the proven trailing-24h count.
 *  - input gate: non-safe-integer inputs are unusable evidence — returned
 *    unavailable with nothing written, so this writer can never produce a
 *    file its own hardened reader rejects.
 *  - A delta is attributable only when the observation gap is at most one
 *    hour (the bucket granularity), and it is attributed to the hour
 *    containing the prior observation — the earliest the growth could have
 *    occurred — so uncertainty causes a bounded undercount at expiry, never
 *    an overcount past the true 24-hour boundary.
 *  - The delta counts toward the emitted value only after it is durably
 *    persisted: a failed write emits the prior proven evidence alone, and the
 *    unchanged baseline re-attributes the delta exactly once later.
 *  - A clock regression (now before the recorded observation) is unavailable:
 *    authority is never rewritten backward; observation resumes once the
 *    clock passes the recorded time.
 *  - A shrinking total (journal GC / engine rebuild) is a new counter
 *    lineage: the window resets (attributes nothing) so every persisted file
 *    keeps sum(buckets) <= last_total by induction.
 *  - Corrupt/unsafe window authority is unavailable: the file is retained
 *    untouched for review and no count is fabricated.
 */
export function observeFinalizedTotal(L: GmanLayout, total: number, nowMs: number): FinalizedObservation {
  if (!Number.isSafeInteger(total) || total < 0) return { state: "unavailable" };
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) return { state: "unavailable" };
  const r = readFinalizedWindow(L);
  if (r.state === "unsafe_or_corrupt") return { state: "unavailable" }; // retained; never overwritten, never zeroed
  const prior = r.state === "valid" ? r.file : null;
  const lastObserved = prior?.last_observed_at_ms ?? nowMs;
  if (nowMs < lastObserved) return { state: "unavailable" }; // clock regression: ordering unprovable, authority untouched
  let priorBuckets = prior?.buckets ?? {};
  let lastTotal = prior?.last_total ?? total; // no prior evidence → nothing attributable
  if (total < lastTotal) {
    // New counter lineage: prior attribution no longer describes this counter.
    priorBuckets = {};
    lastTotal = total;
  }
  const gap = nowMs - lastObserved;
  const delta = gap <= HOUR_MS ? total - lastTotal : 0; // longer gaps cannot be time-placed
  const buckets: Record<string, number> = {};
  const keepFrom = nowMs - WINDOW_MS - HOUR_MS; // retain one expiring bucket beyond the window
  for (const [k, v] of Object.entries(priorBuckets)) {
    if (Number(k) >= keepFrom) buckets[k] = v;
  }
  // Sum rule: Only buckets whose whole hour lies inside the trailing 24h — never overcount.
  const inWindow = (b: Record<string, number>): number =>
    Object.entries(b).reduce((sum, [k, v]) => (Number(k) >= nowMs - WINDOW_MS ? sum + v : sum), 0);
  const provenPriorSum = inWindow(buckets); // what is claimable without the new delta
  if (delta > 0) {
    // Earliest possible occurrence hour: the growth happened somewhere in
    // (lastObserved, now]; claiming the prior observation's hour means it can
    // only expire early, never live past its true 24-hour boundary.
    const hourKey = String(Math.floor(lastObserved / HOUR_MS) * HOUR_MS);
    buckets[hourKey] = (buckets[hourKey] ?? 0) + delta;
  }
  try {
    safeWriteFileAtomic(finalizedWindowPath(L), JSON.stringify({ version: 1, last_total: total, last_observed_at_ms: nowMs, buckets } satisfies FinalizedWindowFile) + "\n", {
      mode: 0o600,
      trustedRoot: L.root,
    });
  } catch {
    // The delta was not durably persisted, so it is not proven evidence: emit
    // the prior proven buckets alone. The old baseline survives on disk, so
    // the same growth is attributed exactly once by a later successful
    // observation — never counted now and re-counted after restart.
    return { state: "ok", finalized24h: provenPriorSum };
  }
  return { state: "ok", finalized24h: inWindow(buckets) };
}

/** Age of the newest journal segment write; null when no journal evidence exists. */
export function lastCaptureAgeMs(L: GmanLayout, nowMs: number): number | null {
  try {
    const dir = L.journalDir;
    let newest = 0;
    for (const name of fs.readdirSync(dir)) {
      if (name !== "records.log" && !/^records\.log\.\d{4}$/.test(name)) continue;
      const st = fs.lstatSync(path.join(dir, name));
      if (st.isFile() && st.mtimeMs > newest) newest = st.mtimeMs;
    }
    return newest > 0 ? Math.max(0, nowMs - newest) : null;
  } catch {
    return null;
  }
}

export class HealthChannel {
  private timer?: NodeJS.Timeout;
  private lastPostedShape?: string;
  private lastPostMs = 0;
  private pausedReason?: string;
  /** Set once finalization begins — no non-final work may run afterwards. */
  private closed = false;
  /** Set while a required measurement's durable evidence is unavailable (e.g. corrupt window authority): the channel idles rather than fabricating. */
  private evidenceIssue?: string;
  /** The currently in-flight tick, awaited by finalization so a pending post can never follow the final. */
  private inFlight: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly fetcher: HealthPostFetcher;
  private readonly tickMs: number;
  private readonly cadenceMs: number;

  constructor(private readonly cfg: HealthChannelConfig) {
    this.now = cfg.now ?? (() => Date.now());
    this.fetcher = cfg.fetcher ?? defaultPostFetcher;
    this.tickMs = cfg.tickMs ?? 30_000;
    this.cadenceMs = cfg.cadenceMs ?? 300_000;
  }

  /** The channel's own current state (for status/doctor). */
  state(): ChannelState {
    if (!this.pausedReason) {
      const r = this.readiness();
      if (r.ok) this.hydratePersistedIncompatibility(r.origin);
    }
    if (this.pausedReason) return { state: "paused", reason: this.pausedReason };
    if (this.evidenceIssue) return { state: "idle", reason: this.evidenceIssue };
    const r = this.readiness();
    return r.ok ? { state: "posting" } : { state: "idle", reason: r.reason };
  }

  /** Resolve the finalized_24h evidence; null when it cannot be established (never fabricated). */
  private resolveFinalized24h(nowMs: number): number | null {
    const fin = this.cfg.source.finality();
    if (fin.finalized.kind === "window24h") return fin.finalized.value;
    const obs = observeFinalizedTotal(this.cfg.L, fin.finalized.value, nowMs);
    return obs.state === "ok" ? obs.finalized24h : null;
  }

  /**
   * A persisted health-coordinate incompatibility survives restart: it clears
   * only when the coordinate key changes (upgrade/config change → the cached
   * verdict reads unknown under the new key), never by constructing a fresh
   * channel. Hydrated from the full-key verdict cache before any post.
   */
  private hydratePersistedIncompatibility(origin: string): void {
    if (this.pausedReason) return;
    const v = readVerdict(this.cfg.L, this.compatKey(origin), "health", this.now());
    if (v.verdict === "incompatible") this.pausedReason = "incompatible_health_contract";
  }

  private compatKey(origin: string): CompatKey {
    const a = this.cfg.adapter;
    return {
      origin,
      recorderVersion: RECORDER_VERSION,
      own: { activity: a.activityContract, envelope: ENVELOPE_VERSION_SPOKEN, health: HEALTH_SCHEMA },
    };
  }

  /** Everything required to authenticate a post; typed reason when not. */
  private readiness(): { ok: true; origin: string; apiKey: string; installationId: string } | { ok: false; reason: string } {
    const idR = readInstallationId(this.cfg.L);
    if (idR.state === "absent") return { ok: false, reason: "identity_absent" };
    if (idR.state === "unsafe_or_corrupt") return { ok: false, reason: "identity_unsafe" };
    let target;
    try {
      target = readDeliveryTarget(this.cfg.L);
    } catch {
      return { ok: false, reason: "target_unsafe" };
    }
    if (target.kind !== "external") return { ok: false, reason: "local_only" };
    const d = resolveRecorderDelivery(this.cfg.L, this.cfg.env);
    if (d.status !== "ready" || !d.target.apiKey) return { ok: false, reason: d.status === "paused" ? d.reason : "credential_missing" };
    return { ok: true, origin: target.id, apiKey: d.target.apiKey, installationId: idR.installationId };
  }

  /**
   * Assemble live facts (no seq yet — allocated only when a post is due).
   * `finalized24h` must be the already-resolved proven evidence — callers
   * resolve it first and skip the report entirely when it is unavailable.
   */
  private facts(installationId: string, origin: string, final: HealthFacts["final"], finalized24h: number, daemonOverride?: { state: DaemonStateV1; code?: string }): HealthFacts {
    const nowMs = this.now();
    const a = this.cfg.adapter;
    const d = daemonOverride ?? this.cfg.source.daemonState();
    const fin = this.cfg.source.finality();
    const workerReason = this.cfg.source.workerPausedReason();
    const key = this.compatKey(origin);
    let deliveryState: "ready" | "paused" | "incompatible" = "ready";
    let deliveryCode: string | undefined;
    if (workerReason !== undefined) {
      deliveryState = workerReason.startsWith("incompatible_") ? "incompatible" : "paused";
      deliveryCode = workerReason;
    }
    const lastAck = this.cfg.source.lastAckMs();
    return {
      installationId,
      seq: 0, // placeholder; set by post()
      recorderVersion: RECORDER_VERSION,
      adapterId: a.id,
      adapterInterface: a.interfaceVersion,
      adapterHostVersionObserved: a.observedVersion,
      activityContract: a.activityContract,
      envelopeVersion: ENVELOPE_VERSION_SPOKEN,
      // The poster runs inside the daemon: liveness is first-hand (heartbeat
      // freshly written by the same process), so heartbeat age is lt_1m by
      // construction while running/degraded; a final post claims stopping/
      // not_running with no fresh-heartbeat claim.
      daemon: { state: d.state, ...(d.code !== undefined ? { code: d.code } : {}), heartbeatAgeMs: d.state === "running" || d.state === "degraded" ? 0 : null },
      // Capture health is an observation, never asserted from daemon liveness:
      // the source supplies a validated writability check (or null = unknown).
      capture: { journalOk: this.cfg.source.journalOk(), lastCaptureAgeMs: lastCaptureAgeMs(this.cfg.L, nowMs) },
      finality: { open: fin.open, finalized24h, late: fin.late },
      delivery: {
        mode: "external",
        state: deliveryState,
        ...(deliveryCode !== undefined ? { code: deliveryCode } : {}),
        queueDepth: this.cfg.source.queueDepth(),
        lastAckAgeMs: lastAck !== undefined ? Math.max(0, nowMs - lastAck) : null,
      },
      compat: {
        activity: readVerdict(this.cfg.L, key, "activity", nowMs),
        envelope: readVerdict(this.cfg.L, key, "envelope", nowMs),
        health: readVerdict(this.cfg.L, key, "health", nowMs),
      },
      final,
    };
  }

  /** One channel pass: cross-channel checks, transition/cadence decision, post. Never throws. */
  tick(): Promise<void> {
    // The in-flight promise is tracked so finalization can await any pending
    // regular post — a final assertion is always the last report in sequence.
    const p = this.tickBody();
    this.inFlight = p;
    return p;
  }

  private async tickBody(): Promise<void> {
    try {
      if (this.closed || this.pausedReason) return;
      // The event worker's credential pause pauses this channel too
      // (posting would spend the same rejected key). Its coordinate-scoped
      // incompatibility pauses do not.
      const workerReason = this.cfg.source.workerPausedReason();
      if (workerReason !== undefined && CREDENTIAL_REASONS.has(workerReason)) {
        this.pausedReason = workerReason;
        return;
      }
      const r = this.readiness();
      if (!r.ok) return; // idle, typed; re-evaluated every tick
      // A persisted health-coordinate incompatibility survives restart:
      // it clears only via a key change, never by constructing a new channel.
      this.hydratePersistedIncompatibility(r.origin);
      if (this.pausedReason) return;
      // Required-measurement evidence first: unavailable (corrupt/unsafe
      // window authority) means no report this tick — never a fabricated count.
      const finalized24h = this.resolveFinalized24h(this.now());
      if (finalized24h == null) {
        this.evidenceIssue = "finalized_window_unsafe";
        return;
      }
      this.evidenceIssue = undefined;
      const facts = this.facts(r.installationId, r.origin, false, finalized24h);
      const report = buildHealthReport(facts);
      const shape = JSON.stringify({ ...report, seq: 0 });
      const due = shape !== this.lastPostedShape || this.now() - this.lastPostMs >= this.cadenceMs;
      if (!due) return;
      if (this.closed) return; // finalization began while assembling — nothing non-final may post
      await this.post(report, facts, r, shape);
    } catch {
      /* fail-open: never disturb the daemon loop */
    }
  }

  /**
   * Persist the truthfully-observed measurement facts (0600, atomic). The
   * uninstall final consumes these only while fresh — never a reconstruction.
   */
  private persistFinalFacts(f: HealthFacts): void {
    try {
      const nowMs = this.now();
      const snap: FinalFactsSnapshot = {
        version: 1,
        observed_at_ms: nowMs,
        open: f.finality.open,
        finalized_24h: f.finality.finalized24h,
        late: f.finality.late,
        queue_depth: f.delivery.queueDepth,
        ...(f.delivery.lastAckAgeMs != null ? { last_ack_ms: Math.max(0, nowMs - f.delivery.lastAckAgeMs) } : {}),
        ...(f.delivery.code !== undefined ? { worker_reason: f.delivery.code } : {}),
      };
      safeWriteFileAtomic(finalSnapshotPath(this.cfg.L), JSON.stringify(snap) + "\n", { mode: 0o600, trustedRoot: this.cfg.L.root });
    } catch {
      /* best-effort; an absent snapshot only means the uninstall final is skipped */
    }
  }

  private async post(report: HealthReportV1, facts: HealthFacts, r: { origin: string; apiKey: string }, shape: string): Promise<void> {
    let seq: number;
    try {
      seq = allocateSeq(this.cfg.L); // durable before use; a crash here is a legal gap
    } catch {
      return; // seq authority unavailable → stay idle this tick
    }
    const body = JSON.stringify({ ...report, seq });
    let res: { status: number; body: string };
    try {
      res = await this.fetcher(`${r.origin}/v1/dev/health`, r.apiKey, body, 10_000);
    } catch {
      return; // network: retry next tick
    }
    const key = this.compatKey(r.origin);
    const nowMs = this.now();
    if (res.status >= 200 && res.status < 300) {
      // An accepted health report is live evidence the health coordinate is compatible.
      recordVerdicts(this.cfg.L, key, { health: { verdict: "compatible" } }, nowMs);
      this.lastPostedShape = shape;
      this.lastPostMs = nowMs;
      this.persistFinalFacts(facts); // the last truthfully-posted observations, durably
      return;
    }
    if (res.status === 401 || res.status === 403) {
      // Credential evidence → both channels pause; queues retained.
      const reason = res.status === 401 ? "credential_rejected_401" : "credential_rejected_403";
      this.pausedReason = reason;
      this.cfg.source.pauseWorker(reason);
      return;
    }
    let code: string | undefined;
    try {
      code = JSON.parse(res.body)?.code;
    } catch {
      /* no typed code */
    }
    if (res.status === 409 && code === "health_unsupported") {
      // Health-coordinate evidence → this channel only; events continue.
      recordVerdicts(this.cfg.L, key, { health: { verdict: "incompatible", code: "health_unsupported" } }, nowMs);
      this.pausedReason = "incompatible_health_contract";
      return;
    }
    if (res.status === 400) {
      this.pausedReason = "health_report_invalid"; // report-builder bug guard; restart-clearable
      return;
    }
    // 503 (capability off), 5xx, unknown: retryable — next tick.
  }

  /** Immediate first report + periodic transition/cadence checks. */
  async start(): Promise<void> {
    if (this.closed) return;
    await this.tick();
    if (this.closed) return; // finalization began during the initial post — the timer must never install
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref?.();
  }

  /**
   * Best-effort bounded final assertion (graceful stop/uninstall). Consistent
   * with rule (c): the daemon state claimed is stopping/not_running. Marks the
   * channel closed first and awaits any in-flight regular post, so the final
   * report is provably the last in sequence — nothing can supersede
   * confirmed_down from this instance afterwards.
   */
  async postFinal(final: "stopping" | "uninstalled", timeoutMs = 3000): Promise<void> {
    try {
      this.closed = true; // from here, tick() and start() are inert
      if (this.timer) clearInterval(this.timer);
      await this.inFlight.catch(() => {}); // a pending regular post finishes before the final's seq is allocated
      if (this.pausedReason && CREDENTIAL_REASONS.has(this.pausedReason)) return; // cannot authenticate
      if (this.pausedReason === "incompatible_health_contract" || this.pausedReason === "health_report_invalid") return;
      const r = this.readiness();
      if (!r.ok) return;
      this.hydratePersistedIncompatibility(r.origin);
      if (this.pausedReason) return;
      const daemon = { state: (final === "stopping" ? "stopping" : "not_running") as DaemonStateV1 };
      const finalized24h = this.resolveFinalized24h(this.now());
      if (finalized24h == null) return; // unavailable evidence: skip the final, never fabricate
      const finalFacts = this.facts(r.installationId, r.origin, final, finalized24h, daemon);
      this.persistFinalFacts(finalFacts); // graceful-stop observations survive for a later uninstall final
      const report = buildHealthReport(finalFacts);
      let seq: number;
      try {
        seq = allocateSeq(this.cfg.L);
      } catch {
        return;
      }
      await Promise.race([
        this.fetcher(`${r.origin}/v1/dev/health`, r.apiKey, JSON.stringify({ ...report, seq }), timeoutMs),
        new Promise((res) => setTimeout(res, timeoutMs)),
      ]);
    } catch {
      /* best-effort by contract */
    }
  }

  stop(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
  }
}
