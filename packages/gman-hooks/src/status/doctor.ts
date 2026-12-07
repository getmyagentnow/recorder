// Observed status/doctor. Assembles from persisted state files written by
// the running pipeline — heartbeat, worker-state, outbox counts, finality
// counters — never fabricated. A stopped/stale receiver never reports overall
// health "ok" when OTel capture is expected.

import fs from "fs";
import path from "path";
import type { GmanPaths } from "../config";
import { DurableOutbox } from "../delivery/outbox";
import { CaptureService } from "../capture/service";
import { DEFAULT_SETTLEMENT_MS } from "../capture/finality";
import { DeliveryStateController } from "../delivery/delivery-state";
import { countRawGaps } from "../runtime/raw-mirror";
import type { Heartbeat } from "../runtime/orchestrator";
import { readPid } from "../runtime/lifecycle";
import { auditDispositions, type DispositionAudit } from "./disposition-audit";

export interface DoctorReport {
  heartbeat: { present: boolean; ageMs?: number; stale: boolean };
  captureService: { running: boolean; corruptRecords: number; journalRecords: number };
  finality: { finalized: number; open: number; running: number; orphaned: number; abandoned: number; lateObservedByCurrentDaemon: number | "unknown"; subagentsRunning: number; subagentsAbandoned: number; zeroOutputOpen: number; approximate: boolean };
  delivery: { paused: boolean; pausedReason?: string; delivered: number; retries: number; quarantined: number; queueDepth: number; queueBytes: number; lastSuccessMs?: number };
  /**
   * What this daemon resolved (from its heartbeat), combined with the current live
   * ready/paused. Never the observing shell's env. Stale/absent heartbeat → the daemon is
   * not running, so config is `unknown` rather than a fabricated fallback.
   */
  deliveryMode: {
    targetClass: "loopback" | "external" | "unknown";
    cloudForwardingConfigured: boolean | "unknown";
    current: "ready" | "paused" | "not_running";
  };
  raw: { retentionHours: number; gaps: number };
  otelReceiver: { listening: boolean; port?: number };
  captureCompleteness: "ok" | "unknown_or_partial" | "degraded";
  /**
   * Bounded disposition audit: the six semantic dispositions + correlation quality re-derived
   * read-only over the retained journal window (never persisted, never a lifetime total). `approximate`
   * means a whole-unit cap excluded ≥1 unit — the breakdown is then a retained-window subset.
   */
  dispositions: DispositionAudit;
}

const STALE_MS = 5000;

export function assembleDoctor(paths: GmanPaths, opts: { retentionHours: number; expectReceiver: boolean; now: number }): DoctorReport {
  const readJson = <T>(f: string, fb: T): T => {
    try {
      return JSON.parse(fs.readFileSync(f, "utf8")) as T;
    } catch {
      return fb;
    }
  };
  const hb = readJson<Heartbeat | null>(path.join(paths.root, "heartbeat.json"), null);
  const worker = readJson(path.join(paths.root, "worker-state.json"), { paused: false, delivered: 0, retries: 0, quarantined: 0 } as any);
  // Config-level delivery pause (no worker constructed) takes precedence over any
  // worker-level pause. Read via the controller so a corrupt/unknown state is reported
  // as paused (fail safe), never silently "ready".
  const deliveryCfg = new DeliveryStateController(path.join(paths.root, "delivery-state.json")).read();
  const configPaused = deliveryCfg.status === "paused";
  const counters = readJson(paths.finalityState, { corruptRecords: 0, orphaned: 0 } as any);

  // Observe outbox + finality by rebuilding read-only from durable state.
  const svc = new CaptureService(paths.journal, path.join(paths.root, "outbox"), paths.finalityState, { settlementMs: DEFAULT_SETTLEMENT_MS, abandonmentMs: 48 * 60 * 60 * 1000 });
  const rebuilt = svc.rebuild();
  const oc = svc.outbox.counts();
  const fm = svc.metrics();
  // Rebuild() never ticks, so fm.openBuckets counts already-delivered work as open.
  // Reconcile read-only against the durable set (terminal ∪ pending) for a truthful count.
  const durable = new Set(svc.outbox.emittedIds());
  const recon = svc.engine.reconcileOpen(durable);
  // Bounded disposition audit over the retained journal window (read-only, persists nothing).
  const dispositions = auditDispositions(paths.journal);

  const hbAge = hb ? opts.now - hb.updatedMs : undefined;
  const stale = hb ? hbAge! > STALE_MS : true;
  const fresh = Boolean(hb) && !stale;
  // Instance-scoped fields (e.g. per-life late count) are trusted only when the fresh heartbeat's
  // token matches the current pidfile — proving it belongs to the live daemon, not a departed one
  // whose heartbeat file lingers. Missing pidfile or token mismatch → treat as no live instance.
  const pid = readPid(paths.root);
  const liveInstance = fresh && Boolean(hb!.token) && pid !== null && pid.token === hb!.token;
  const receiverListening = Boolean(hb?.receiverListening) && !stale;
  const rawGaps = countRawGaps(path.join(paths.root, "raw-gaps.log"));

  let health: DoctorReport["captureCompleteness"] = "ok";
  if (rebuilt.corruptRecords > 0 || rawGaps > 0) health = "unknown_or_partial";
  if (hb?.degraded) health = "degraded";
  if (opts.expectReceiver && !receiverListening) health = "degraded"; // OTel may be lost — never "ok"

  const paused = configPaused || Boolean(worker.paused);
  // Config enums from the fresh heartbeat only; current status from live worker/delivery
  // state; a stale/absent heartbeat means the daemon is not running (never the observer env).
  const deliveryMode: DoctorReport["deliveryMode"] = {
    targetClass: fresh ? (hb!.deliveryTargetClass ?? "unknown") : "unknown",
    cloudForwardingConfigured: fresh ? (hb!.cloudForwardingConfigured ?? "unknown") : "unknown",
    current: !fresh ? "not_running" : paused ? "paused" : "ready",
  };

  return {
    heartbeat: { present: Boolean(hb), ageMs: hbAge, stale },
    captureService: { running: Boolean(hb) && !stale, corruptRecords: rebuilt.corruptRecords, journalRecords: rebuilt.records },
    finality: {
      // finalized = durably terminal or pending (not "delivered"): fm.finalized is the
      // engine's emitted set, seeded from the outbox = terminal ∪ pending.
      finalized: fm.finalized, open: recon.open, running: recon.running,
      orphaned: counters.orphaned ?? fm.orphaned, abandoned: counters.abandoned ?? fm.abandoned,
      // Late is a per-daemon-life observation: trust it only from a fresh heartbeat whose token
      // matches the current pidfile (the live instance). Doctor's own read-only rebuild never
      // observes lateness and the durable file no longer carries it — so no live instance → "unknown".
      lateObservedByCurrentDaemon: liveInstance ? (hb!.lateObservedByDaemon ?? 0) : "unknown",
      subagentsRunning: fm.subagentsRunning, subagentsAbandoned: fm.subagentsAbandoned,
      zeroOutputOpen: recon.zeroOutput, approximate: recon.approximate,
    },
    delivery: { paused, pausedReason: configPaused && deliveryCfg.status === "paused" ? deliveryCfg.reason : worker.pausedReason, delivered: worker.delivered ?? 0, retries: worker.retries ?? 0, quarantined: worker.quarantined ?? 0, queueDepth: oc.pending, queueBytes: oc.bytes, lastSuccessMs: worker.lastSuccessMs },
    raw: { retentionHours: opts.retentionHours, gaps: rawGaps },
    deliveryMode,
    otelReceiver: { listening: receiverListening, port: hb?.receiverPort },
    captureCompleteness: health,
    dispositions,
  };
}

export function renderDoctor(r: DoctorReport): string {
  const cfg = r.deliveryMode.cloudForwardingConfigured;
  const cloudStr = cfg === "unknown" ? "unknown" : cfg ? "configured" : "not configured";
  return [
    `GMAN hooks — status`,
    ``,
    `capture service : ${r.captureService.running ? "running" : "stopped"}  (journal records: ${r.captureService.journalRecords}, corrupt: ${r.captureService.corruptRecords})`,
    `heartbeat       : ${r.heartbeat.present ? `age ${Math.round(r.heartbeat.ageMs ?? 0)}ms${r.heartbeat.stale ? " STALE" : ""}` : "none"}`,
    `finality        : finalized ${r.finality.finalized}, open ${r.finality.open}${r.finality.approximate ? "~" : ""} (running ${r.finality.running}${r.finality.zeroOutputOpen > 0 ? `, zero-output ${r.finality.zeroOutputOpen}` : ""}), orphaned ${r.finality.orphaned}, abandoned ${r.finality.abandoned}, late observed (current daemon) ${r.finality.lateObservedByCurrentDaemon}`,
    `subagents       : running ${r.finality.subagentsRunning}, abandoned ${r.finality.subagentsAbandoned}`,
    // Retained-window disposition audit (read-only re-derivation; not a lifetime total).
    `dispositions    : mapped ${r.dispositions.dispositions.mapped}, aux-joined ${r.dispositions.dispositions.auxiliary_joined}, operational ${r.dispositions.dispositions.operational}, meta ${r.dispositions.dispositions.meta_ignored}, unsupported ${r.dispositions.dispositions.unsupported}, malformed ${r.dispositions.dispositions.malformed} (retained window${r.dispositions.approximate ? `, approximate — ${r.dispositions.unitsExcluded} unit(s) over cap` : ""})`,
    `correlation      : incomplete ${r.dispositions.correlation_quality.incomplete}, ambiguous ${r.dispositions.correlation_quality.ambiguous}, uncheckable ${r.dispositions.correlation_quality.uncheckable}`,
    `delivery        : ${r.delivery.paused ? `PAUSED (${r.delivery.pausedReason})` : "active"}  delivered ${r.delivery.delivered}, queued ${r.delivery.queueDepth} (${r.delivery.queueBytes}B), retries ${r.delivery.retries}, quarantined ${r.delivery.quarantined}`,
    `last upload     : ${r.delivery.lastSuccessMs ? new Date(r.delivery.lastSuccessMs).toISOString() : "never"}`,
    // Daemon-observed (from its heartbeat), never this shell's env.
    `delivery mode   : ${r.deliveryMode.current} — target ${r.deliveryMode.targetClass}, cloud forwarding ${cloudStr}`,
    `otel receiver   : ${r.otelReceiver.listening ? `listening :${r.otelReceiver.port}` : "not listening (OTel may be lost — see A3)"}`,
    `raw retention   : ${r.raw.retentionHours}h (local only, never uploaded)${r.raw.gaps > 0 ? ` — ${r.raw.gaps} GAP(s)` : ""}`,
    `capture health  : ${r.captureCompleteness}`,
  ].join("\n");
}
