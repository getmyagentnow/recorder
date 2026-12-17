// Runtime orchestration. Wires the real pipeline:
//   OTLP receiver + hooks → journal → (incremental raw mirror) → finality →
//   durable outbox (bounded + auto-compacted) → delivery worker
// with a persisted heartbeat, a single-flight drain guard, and a safe singleton
// lifecycle.

import fs from "fs";
import path from "path";
import http from "http";
import os from "os";
import { resolvePaths, DEFAULT_LIMITS, cloudForwardingEnabled, type GmanPaths, type Limits } from "../config";
import { classifyTarget } from "../delivery/ingest-client";
import { nodeNamespace } from "../ids";
import { CaptureService } from "../capture/service";
import { DEFAULT_SETTLEMENT_MS, type FinalityConfig } from "../capture/finality";
import { makeRepoResolver, repoKeyProblem, repoPaths, type RepoKeyProblem } from "../capture/repo-info";
import { SessionMap } from "../capture/session-map";
import { createOtlpReceiver } from "../capture/otlp-receiver";
import { recordTelemetryOutcome } from "../capture/receiver-outcomes";
import { gcRaw } from "../capture/raw-store";
import { makeRawMirror, type RawMirror } from "./raw-mirror";
import { readHeartbeatAuthority } from "./lifecycle";
import { gcJournalSegments } from "../journal/gc";
import { DeliveryWorker } from "../delivery/queue";
import { LocalFileSink } from "../delivery/sinks/local-file-sink";
import { buildSink, workerStateFile } from "../delivery/sinks/build";
import type { ActivitySink } from "@gman-ai/activity-core";
import { nodeFetcher, type Fetcher, type IngestTarget } from "../delivery/ingest-client";
import { DeliveryStateController } from "../delivery/delivery-state";
import type { DeliveryConfig } from "../config/runtime-config";
import { acquireSingleton } from "./lifecycle";

export interface Heartbeat {
  pid: number;
  updatedMs: number;
  receiverListening: boolean;
  receiverPort?: number;
  /** Same token as the pidfile — stop() must match both. */
  token?: string;
  /** Set when a background drain failed; status shows degraded. */
  degraded?: boolean;
  degradedReason?: string;
  /**
   * The daemon's own start-time delivery configuration, so `status` from another
   * shell reports what the daemon actually resolved — never that shell's env. These are
   * config enums only: No apiKey, credentialId/digest, or origin is ever persisted.
   *  - deliveryTargetClass: loopback vs external (undefined when paused with no target).
   *  - cloudForwardingConfigured: was GMAN_ENABLE_CLOUD_FORWARDING=1 in the daemon's env.
   */
  deliveryTargetClass?: "loopback" | "external";
  cloudForwardingConfigured?: boolean;
  /** Set when the daemon's GMAN_REPO_HASH_KEY was rejected, so sessions carry no repository ids. */
  repoKeyProblem?: RepoKeyProblem;
  /**
   * Late records observed by this daemon instance since it started. Published here (fresh +
   * token-scoped) rather than in the durable finality-state counters, because lateness is a
   * per-life observation the journal cannot reconstruct on restart — a stale file would otherwise
   * attribute a previous daemon's count to a new one. Read only from a fresh heartbeat; absent →
   * unknown/not-running (never an old value).
   */
  lateObservedByDaemon?: number;
  /** The startup-record nonce this daemon was launched with (detached handoff proof). */
  startupNonce?: string;
}

export interface OrchestratorConfig {
  paths?: GmanPaths;
  limits?: Limits;
  /** Resolved delivery config (preferred). When `paused`, no worker is constructed. */
  delivery?: DeliveryConfig;
  /** Back-compat: a bare ready target (treated as { status:"ready", target }). */
  target?: IngestTarget;
  fetcher?: Fetcher;
  rand?: () => number;
  settlementMs?: number;
  abandonmentMs?: number;
  receiverPort?: number;
  /** Accepted local secret(s); an array enables dual-slot acceptance during rotation. */
  localSecret?: string | string[];
  /** Detached-handoff startup nonce, echoed into every heartbeat this instance writes. */
  startupNonce?: string;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** Keep only sessions that also produced hook records (machine-wide telemetry, per-project hooks). */
  requireHookEvidence?: boolean;
  /**
   * cwd -> session.repo. Defaults to reading .git under the session's cwd with this
   * install's repo key; `null` turns repository facts off.
   */
  repoFor?: FinalityConfig["repoFor"] | null;
}

function nodeSeed(root: string): string {
  const f = path.join(root, "node-seed");
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    const seed = require("crypto").randomBytes(16).toString("hex");
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, seed, { mode: 0o600 });
    return seed;
  }
}

export class Orchestrator {
  readonly paths: GmanPaths;
  readonly limits: Limits;
  readonly capture: CaptureService;
  /** Present only when delivery config is `ready`; absent while delivery is paused. With several sinks, the gateway's worker (else the first). */
  readonly worker?: DeliveryWorker;
  /** One worker per sink; empty while delivery is paused. */
  readonly workers: DeliveryWorker[] = [];
  private sinkInstances: ActivitySink[] = [];
  readonly deliveryState: DeliveryStateController;
  readonly sessions: SessionMap;
  readonly nodeNs: string;
  private rawMirror: RawMirror;
  private receiver?: http.Server;
  private timer?: NodeJS.Timeout;
  private release?: () => void;
  private draining = false; // single-flight guard
  private now: () => number;
  private settlementMs: number;
  private abandonmentMs: number;
  private token?: string;
  /** Daemon-resolved delivery config enums, echoed into every heartbeat (no secret). */
  private readonly deliveryTargetClass?: "loopback" | "external";
  private readonly cloudForwardingConfigured: boolean;
  private readonly repoKeyProblem: RepoKeyProblem | undefined;

  constructor(private readonly cfg: OrchestratorConfig) {
    this.paths = cfg.paths ?? resolvePaths();
    this.limits = cfg.limits ?? DEFAULT_LIMITS;
    this.now = cfg.now ?? (() => Date.now());
    this.settlementMs = cfg.settlementMs ?? DEFAULT_SETTLEMENT_MS;
    this.abandonmentMs = cfg.abandonmentMs ?? 48 * 60 * 60 * 1000;
    this.nodeNs = nodeNamespace(nodeSeed(this.paths.root));
    this.sessions = new SessionMap(this.paths.sessionMap);
    const multi = cfg.delivery?.status === "ready" && cfg.delivery.sinks?.length ? cfg.delivery : undefined;
    this.capture = new CaptureService(
      this.paths.journal,
      path.join(this.paths.root, "outbox"),
      this.paths.finalityState,
      {
        settlementMs: this.settlementMs,
        abandonmentMs: this.abandonmentMs,
        now: this.now,
        repoPathsFor: repoPaths,
        home: os.homedir(),
        ...(cfg.repoFor === null
          ? {}
          : { repoFor: cfg.repoFor ?? makeRepoResolver(path.dirname(this.paths.finalityState), cfg.env ?? process.env) }),
      },
      this.sessions,
      cfg.requireHookEvidence ? { requireHookEvidence: true } : undefined,
      multi ? { sinks: multi.sinks!.map((x) => x.id), legacySink: multi.legacySink } : undefined
    );
    // Capture (above) always constructs. Delivery is independent: a paused config
    // constructs no worker (no dummy/fallback target) — the delivery-state controller
    // records the closed reason instead. Only a `ready` config builds the worker.
    this.deliveryState = new DeliveryStateController(path.join(this.paths.root, "delivery-state.json"));
    const delivery: DeliveryConfig =
      cfg.delivery ?? (cfg.target ? { status: "ready", target: cfg.target } : { status: "paused", reason: "credential_missing" });
    // Fail-safe: an ununderstood prior pause (corrupt/unknown/future) always wins.
    // It is neither resumed by a fresh ready config nor overwritten by a current known
    // pause reason (which a later corrective restart could then clear) — it is preserved
    // verbatim, with no worker, until explicitly understood.
    const prior = this.deliveryState.read();
    const blockedByUnknownPause = prior.status === "paused" && prior.reason === "unknown";
    if (blockedByUnknownPause) {
      // preserve the unknown pause exactly as persisted; construct no worker.
    } else if (delivery.status === "ready") {
      this.deliveryState.setReady();
      // Consent resolved by the caller from durable config is passed to the
      // ingest gate exactly like the env flag; nothing else about the gate changes.
      const workerEnv = delivery.cloudConsent ? { ...(cfg.env ?? process.env), GMAN_ENABLE_CLOUD_FORWARDING: "1" } : cfg.env;
      if (delivery.sinks?.length) {
        const ctx = { root: this.paths.root, target: delivery.target, fetcher: cfg.fetcher ?? nodeFetcher, env: workerEnv };
        for (const spec of delivery.sinks) {
          const sink = buildSink(spec, ctx);
          this.sinkInstances.push(sink);
          this.workers.push(
            new DeliveryWorker({
              outbox: this.capture.outbox.forSink(spec.id),
              sink,
              rand: cfg.rand ?? Math.random,
              stateFile: workerStateFile(this.paths.root, spec.id, delivery.legacySink),
              ...(spec.type === "gateway" ? { credentialId: delivery.credentialId } : {}),
              env: workerEnv,
            })
          );
        }
        this.worker = this.workers[delivery.sinks.findIndex((x) => x.type === "gateway")] ?? this.workers[0];
      } else this.worker = new DeliveryWorker({
        outbox: this.capture.outbox,
        ...(delivery.sink === "local-file" ? { sink: new LocalFileSink(path.join(this.paths.root, "sessions")) } : {}),
        target: delivery.target,
        fetcher: cfg.fetcher ?? nodeFetcher,
        rand: cfg.rand ?? Math.random,
        stateFile: path.join(this.paths.root, "worker-state.json"),
        credentialId: delivery.credentialId,
        env: workerEnv,
      });
      if (!delivery.sinks?.length) this.workers.push(this.worker);
    } else {
      this.deliveryState.setPaused(delivery.reason);
    }
    // Record the daemon's own resolved delivery configuration (enums only, no secret)
    // so `status` reflects the daemon, not the observing shell's env. Target class is known
    // only for a ready config (a paused config established no target).
    this.deliveryTargetClass = delivery.status === "ready" ? classifyTarget(delivery.target.baseUrl).klass : undefined;
    this.cloudForwardingConfigured = cloudForwardingEnabled(cfg.env ?? process.env) || (delivery.status === "ready" && !!delivery.cloudConsent);
    this.repoKeyProblem = cfg.repoFor === undefined ? repoKeyProblem(cfg.env ?? process.env) : undefined;
    this.rawMirror = makeRawMirror(this.paths.journal, path.join(this.paths.root, "raw-cursor.json"), {
      root: this.paths.rawStore,
      maxAgeMs: this.limits.rawMaxAgeMs,
      maxBytes: this.limits.rawMaxBytes,
      now: this.now,
    });
  }

  private heartbeatFile(): string {
    return path.join(this.paths.root, "heartbeat.json");
  }

  /**
   * Persist ingest-only traffic proof: invoked exclusively from the receiver's
   * onIngested (auth passed and the record was actually captured). Auth-only
   * probes never reach this. Fingerprints only; bound to this daemon's token +
   * bound port so a stale observation can never prove a later configuration.
   */
  private boundPortForProof?: number;
  private recordIngestProof(slotFp: string): void {
    try {
      const p = path.join(this.paths.root, "state", "traffic.json");
      // No-follow, descriptor-validated read: a symlinked/foreign/loose traffic
      // file is treated as absent evidence, never trusted or followed.
      let cur: any = null;
      try {
        const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const st = fs.fstatSync(fd);
          const uid = typeof process.getuid === "function" ? process.getuid() : -1;
          if (st.isFile() && (uid < 0 || st.uid === uid) && (st.mode & 0o777) === 0o600) {
            cur = JSON.parse(fs.readFileSync(fd, "utf8"));
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        /* fresh */
      }
      const sameInstance = cur && cur.daemon_token === this.token;
      // The watermark is globally monotonic across daemon restarts, so a proof
      // baseline captured before a restart stays comparable (rotation restarts
      // the daemon between begin and finalize). Per-slot marks and the token/
      // port binding are still instance-scoped — a stale observation can never
      // prove the current configuration.
      const watermark = (Number.isInteger(cur?.watermark) ? cur.watermark : 0) + 1;
      const by_fp = sameInstance && cur.by_fp && typeof cur.by_fp === "object" ? cur.by_fp : {};
      by_fp[slotFp] = watermark;
      const next = { daemon_token: this.token, receiver_port: this.boundPortForProof, watermark, by_fp };
      fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
      // Random-suffix scratch (never a predictable fixed .tmp), 0600, fsynced,
      // atomic rename, parent-dir fsync — proof evidence is durable authority.
      const tmp = `${p}.${require("crypto").randomBytes(6).toString("hex")}.tmp`;
      const wfd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      try {
        fs.writeSync(wfd, JSON.stringify(next));
        fs.fsyncSync(wfd);
      } finally {
        fs.closeSync(wfd);
      }
      fs.renameSync(tmp, p);
      try {
        const dfd = fs.openSync(path.dirname(p), "r");
        try {
          fs.fsyncSync(dfd);
        } finally {
          fs.closeSync(dfd);
        }
      } catch {
        /* best-effort dir fsync */
      }
    } catch {
      /* proof is best-effort; capture already persisted */
    }
  }
  writeHeartbeat(hb: Partial<Heartbeat>): void {
    const cur = this.readHeartbeat();
    // Instance boundary: a heartbeat written by this daemon carries this.token. Inherit the
    // persisted heartbeat only when it belongs to this same instance; when the persisted token is a
    // different (previous) daemon's — or absent — do not carry its per-life instance-scoped fields
    // forward. Otherwise a new daemon's first heartbeat would refresh the old late count under a new
    // token + fresh timestamp, and status would briefly attribute it to the new instance.
    const myToken = this.token ?? hb.token; // real daemon: always this.token (set at start)
    const sameInstance = cur !== null && myToken !== undefined && cur.token === myToken;
    const base: Partial<Heartbeat> = sameInstance ? cur : {};
    // Config enums always win (a restart with changed config must not inherit a stale class).
    const merged: Heartbeat = {
      pid: process.pid,
      receiverListening: false,
      lateObservedByDaemon: 0, // clean per-instance default; carried within-life via `base`, or set by `hb`
      ...base,
      ...hb,
      token: myToken ?? base.token,
      ...(this.cfg.startupNonce ? { startupNonce: this.cfg.startupNonce } : {}),
      deliveryTargetClass: this.deliveryTargetClass,
      cloudForwardingConfigured: this.cloudForwardingConfigured,
      repoKeyProblem: this.repoKeyProblem,
      updatedMs: this.now(),
    };
    fs.mkdirSync(this.paths.root, { recursive: true, mode: 0o700 });
    const tmp = `${this.heartbeatFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 });
    fs.renameSync(tmp, this.heartbeatFile());
    // Durable authority: fsync the parent so a crash cannot lose the rename.
    try {
      const dfd = fs.openSync(this.paths.root, "r");
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      /* best-effort on exotic filesystems */
    }
  }
  readHeartbeat(): Heartbeat | null {
    // Three-state authority read: unsafe/corrupt is never silently treated as
    // absent for identity purposes, but this convenience getter maps both
    // non-valid states to null (identity-critical callers use the lifecycle
    // authority readers directly).
    const r = readHeartbeatAuthority(this.paths.root);
    return r.state === "valid" ? (r.record as Heartbeat) : null;
  }

  private outboxBounds() {
    return { maxBytes: this.limits.queueMaxBytes, maxAgeMs: this.limits.queueMaxAgeMs };
  }

  private readRawCursorSegment(): number {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(this.paths.root, "raw-cursor.json"), "utf8"));
      return typeof c.segment === "number" ? c.segment : 0;
    } catch {
      return 0;
    }
  }

  /** One deterministic pass. Single-flight: overlapping calls are skipped. */
  async drainOnce(nowMs: number = this.now()): Promise<{ finalized: number; skipped?: boolean }> {
    if (this.draining) return { finalized: 0, skipped: true };
    this.draining = true;
    try {
      this.capture.poll();
      this.rawMirror.mirror(); // incremental
      gcRaw({ root: this.paths.rawStore, maxAgeMs: this.limits.rawMaxAgeMs, maxBytes: this.limits.rawMaxBytes, now: this.now });
      const items = this.capture.settle(nowMs);
      this.capture.outbox.enforceBounds(this.outboxBounds(), nowMs);
      if (this.capture.outbox.shouldCompact()) this.capture.outbox.compact();
      // Sealed-segment journal GC: a segment is retired only when it
      // is below the capture cursor, the raw-mirror cursor, and the lowest
      // segment any still-open finality bucket depends on. A 2-hour tool's
      // PreToolUse therefore survives until it completes — GC follows proven
      // finality, not elapsed time.
      const rawSeg = this.readRawCursorSegment();
      const minOpen = this.capture.minOpenSegment();
      const minSafeSegment = Math.min(this.capture.consumedSegment(), rawSeg, minOpen);
      const jgc = gcJournalSegments(this.paths.journal, { maxAgeMs: this.limits.journalSegMaxAgeMs, now: this.now, minSafeSegment });
      // Retire terminal ids whose journal segments are gone (bounded index).
      if (jgc.removedSegments > 0) this.capture.outbox.retireTerminalBelowSegment(jgc.lowestRetainedSegment);
      // Propagate the retained-journal boundary so the restart-stable response correlation is
      // re-derived only from retained evidence (and to bound late-identity memory).
      this.capture.setRetainedSegmentBoundary(jgc.lowestRetainedSegment);
      // Publish this instance's per-life late observation into the fresh, token-scoped heartbeat so
      // status attributes it to the current daemon only — never a stale durable value on restart.
      this.writeHeartbeat({ lateObservedByDaemon: this.capture.metrics().lateRecords });
      // Delivery is skipped entirely when paused (no worker) — capture above still ran.
      // Sinks deliver independently: a slow or failing one never holds up another.
      await Promise.all(this.workers.map((w) => w.pump(nowMs)));
      return { finalized: items.length };
    } finally {
      this.draining = false;
    }
  }

  /**
   * Normal `--drain` — poll, settle at the real current time (so only
   * genuinely terminal / session-closed / already-past-abandonment work
   * finalizes), and deliver the durable pending queue. It never manufactures the
   * passage of 48 hours, so a still-running tool stays open.
   */
  async drainAll(): Promise<{ finalized: number }> {
    return this.drainInternal(false);
  }

  /**
   * Explicit, separately-named forced abandonment (never the default): advance
   * virtual time past the abandonment window so still-open work finalizes as
   * abandoned orphans. Only for an operator who deliberately wants this.
   */
  async drainForceAbandonOpen(): Promise<{ finalized: number }> {
    return this.drainInternal(true);
  }

  private async drainInternal(forceAbandon: boolean): Promise<{ finalized: number }> {
    this.capture.rebuild();
    this.rawMirror.mirror();
    // Normal drain advances only by the (seconds-scale) settlement window so
    // already-terminal / closed work finalizes without waiting in real time —
    // it never advances the 48h abandonment window, so a still-running tool
    // stays open. Forced abandonment is the separate explicit path.
    const settleAt = forceAbandon
      ? this.now() + this.abandonmentMs + this.settlementMs + 1
      : this.now() + this.settlementMs + 1;
    const items = this.capture.settle(settleAt);
    this.capture.outbox.enforceBounds(this.outboxBounds(), this.now());
    // Deliver: a fresh worker retries all pending once, then honors backoff. When
    // delivery is paused (no worker), capture/settle above still ran — we simply skip.
    for (const worker of this.workers) {
      let prevPending = Infinity;
      for (let guard = 0; guard < 1000; guard++) {
        if (worker.snapshot().paused) break;
        const pending = worker.pendingCount();
        if (pending === 0) break;
        await worker.pump(this.now() + (guard + 1) * 60_000);
        const after = worker.pendingCount();
        if (after >= prevPending && after === pending) break;
        prevPending = after;
      }
    }
    if (this.capture.outbox.shouldCompact()) this.capture.outbox.compact();
    return { finalized: items.length };
  }

  /**
   * Start the foreground service (honest naming — no OS supervision is installed
   * yet; `start` runs in the foreground and is stopped via `stop`). Acquires the
   * singleton lock; on a port collision it fails cleanly: writes a degraded
   * heartbeat and releases the lock so a retry can succeed.
   */
  async start(): Promise<void> {
    const lock = acquireSingleton(this.paths.root, this.now()); // singleton
    this.release = lock.release;
    this.token = lock.record.token;
    this.capture.rebuild();
    const port = this.cfg.receiverPort ?? 0;
    this.receiver = createOtlpReceiver({
      port,
      journalPath: this.paths.journal,
      nodeNs: this.nodeNs,
      maxCompressedBytes: this.limits.otlpMaxCompressedBytes,
      maxDecompressedBytes: this.limits.otlpMaxDecompressedBytes,
      maxFrameBytes: this.limits.maxFrameBytes, // coherent limit
      now: this.now,
      localSecret: this.cfg.localSecret,
      onIngested: (slotFp) => this.recordIngestProof(slotFp), // ingest-only proof channel
      onOutcome: (o) => recordTelemetryOutcome(this.paths.root, o, this.now()),
    });
    try {
      await new Promise<void>((resolve, reject) => {
        this.receiver!.once("error", reject);
        this.receiver!.listen(port, "127.0.0.1", () => resolve());
      });
    } catch (e) {
      // Clean fail — degraded status + release singleton so retry works. Explicit late=0:
      // a fresh instance's first heartbeat never carries a prior daemon's per-life count.
      this.writeHeartbeat({ receiverListening: false, token: this.token, degraded: true, degradedReason: `receiver_bind_failed:${(e as any)?.code ?? "ERR"}`, lateObservedByDaemon: 0 });
      this.release?.();
      this.release = undefined;
      throw e;
    }
    const boundPort = (this.receiver!.address() as any).port;
    this.boundPortForProof = boundPort;
    // Initial healthy heartbeat: explicit late=0 (nothing observed late yet this life).
    this.writeHeartbeat({ receiverListening: true, receiverPort: boundPort, token: this.token, degraded: false, lateObservedByDaemon: 0 });
    this.timer = setInterval(() => {
      // A background drain failure updates degraded health — never an
      // unhandled rejection or a stale heartbeat.
      this.drainOnce()
        .then(() => this.writeHeartbeat({ receiverListening: true, receiverPort: boundPort, token: this.token, degraded: false }))
        .catch((err) => this.writeHeartbeat({ receiverListening: true, receiverPort: boundPort, token: this.token, degraded: true, degradedReason: `drain_error:${String(err?.message ?? err).slice(0, 80)}` }));
    }, 1000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.receiver) await new Promise<void>((r) => this.receiver!.close(() => r()));
    this.writeHeartbeat({ receiverListening: false });
    for (const s of this.sinkInstances) await (s as { close?: () => Promise<void> }).close?.().catch(() => {});
    this.release?.();
  }
}
