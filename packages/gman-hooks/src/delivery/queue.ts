// Outbox-backed delivery worker. Pending items, acknowledgements,
// retry schedule, and quarantine all live in the durable outbox — a worker
// restart resumes from disk, not memory. Pause state + counters persist too.

import fs from "fs";
import path from "path";
import type { OutboxPort } from "./outbox";
import { withoutPlainRepoNames, withRiskFlags, type ActivitySink, type SinkResult } from "@gman-ai/activity-core";
import type { DeliveryItem } from "../types";
import { plainRepoNamesEnabled } from "../config";
import type { Fetcher, IngestTarget } from "./ingest-client";
import { backoffMs } from "./response-policy";
import { GatewaySink } from "./sinks/gateway-sink";
import { LocalFileSink } from "./sinks/local-file-sink";

export interface WorkerCounters {
  delivered: number;
  quarantined: number;
  retries: number;
  paused: boolean;
  pausedReason?: string;
  /** credentialId (SHA-256) active when a 401/403 pause was set — recovery equality only. */
  rejectedCredentialId?: string;
  lastSuccessMs?: number;
  /** Typed reason and time of the latest retry, cleared by the next success. Status shows why records wait. */
  lastRetryReason?: string;
  lastRetryMs?: number;
}

export interface WorkerConfig {
  /** A single-sink outbox, or one sink's view of a multi-sink outbox. */
  outbox: OutboxPort;
  /** Destination. When omitted, the GMAN ingest gateway at `target` is used (the original behavior). */
  sink?: ActivitySink;
  target?: IngestTarget;
  fetcher?: Fetcher;
  rand: () => number;
  /** Durable worker-state file (pause/counters) so restart resumes correctly. */
  stateFile: string;
  /** credentialId (SHA-256) of the active credential — drives 401/403 rotation recovery. */
  credentialId?: string;
  env?: NodeJS.ProcessEnv;
}

const CREDENTIAL_REJECTION_REASONS = new Set(["credential_rejected_401", "credential_rejected_403"]);

function loadCounters(file: string): WorkerCounters {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as WorkerCounters;
  } catch {
    return { delivered: 0, quarantined: 0, retries: 0, paused: false };
  }
}
function persistCounters(file: string, c: WorkerCounters): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export class DeliveryWorker {
  private counters: WorkerCounters;
  // On a fresh process, the first pump retries every pending item once
  // immediately — a restart is a legitimate retry trigger, and it keeps retry
  // schedules coherent across processes (a stale future schedule from a crashed
  // worker never strands an item).
  private firstPump = true;
  readonly sink: ActivitySink;

  constructor(private readonly cfg: WorkerConfig) {
    if (cfg.sink) this.sink = cfg.sink;
    else if (cfg.target && cfg.fetcher) this.sink = new GatewaySink(cfg.target, cfg.fetcher, cfg.env);
    else throw new Error("DeliveryWorker needs a sink, or a target and fetcher");
    this.counters = loadCounters(cfg.stateFile);
    // Startup recovery: a persisted credential-rejection pause clears only when we
    // can prove rotation — both the rejected id and the current id are present and
    // demonstrably different. A missing id on either side proves nothing → stay paused.
    // Never auto-resume the same key; never touch a non-credential pause reason.
    const r = this.counters.pausedReason;
    const rejected = this.counters.rejectedCredentialId;
    if (this.counters.paused && r !== undefined && CREDENTIAL_REJECTION_REASONS.has(r)
        && rejected && cfg.credentialId && rejected !== cfg.credentialId) {
      this.counters.rejectedCredentialId = undefined;
      this.resume(); // persists cleared state
    }
  }

  pause(reason: string): void {
    // A credential-rejection pause (from either channel: the
    // health channel's 401/403 is routed here too) records the active credentialId so a
    // restart can distinguish rotation (resume) from the same rejected key.
    if (CREDENTIAL_REJECTION_REASONS.has(reason)) this.counters.rejectedCredentialId = this.cfg.credentialId;
    this.counters.paused = true;
    this.counters.pausedReason = reason;
    persistCounters(this.cfg.stateFile, this.counters);
  }
  resume(): void {
    this.counters.paused = false;
    this.counters.pausedReason = undefined;
    persistCounters(this.cfg.stateFile, this.counters);
  }


  /** One delivery pass over due pending items, in batches of the sink's maxBatch. Deterministic given nowMs. */
  async pump(nowMs: number): Promise<void> {
    if (this.counters.paused) return;
    const fresh = this.firstPump;
    this.firstPump = false;
    // Honor backoff after the first pass.
    const due = this.cfg.outbox.pending().filter((e) => fresh || nowMs >= e.nextAttemptMs);
    const size = Math.max(1, Math.min(Math.floor(this.sink.maxBatch ?? 1), 1000));
    // Plain repository/branch names reach only the local session files, unless the user
    // opted in. Decided by the sink's class, never by anything a sink says about itself.
    // Risk flags go only to the local session files.
    const local = this.sink instanceof LocalFileSink;
    const plain = local || plainRepoNamesEnabled(this.cfg.env ?? process.env);
    const outbound = ({ activity, flags }: DeliveryItem): unknown => {
      const a = local ? withRiskFlags(activity, flags) : activity;
      return plain ? a : withoutPlainRepoNames(a);
    };
    for (let i = 0; i < due.length && !this.counters.paused; i += size) {
      const chunk = due.slice(i, i + size);
      let results: SinkResult[] = [];
      try {
        results = await this.sink.deliver(chunk.map((e) => ({ event_id: e.id, session_id: e.item.session_id, activity: outbound(e.item) })));
      } catch {
        results = [];
      }
      const byId = new Map(results.map((r) => [r.event_id, r]));
      for (const e of chunk) {
        if (this.counters.paused) break; // the rest stays queued, unscheduled
        const r = byId.get(e.id) ?? { event_id: e.id, outcome: "retry" as const, reason: "sink_error" };
        if (r.outcome === "ack" || r.outcome === "duplicate") {
          this.cfg.outbox.ack(e.id, nowMs);
          this.counters.delivered += 1;
          this.counters.lastSuccessMs = nowMs;
          delete this.counters.lastRetryReason;
          delete this.counters.lastRetryMs;
        } else if (r.outcome === "reject") {
          this.cfg.outbox.quarantine(e.id, r.reason, nowMs);
          this.counters.quarantined += 1;
        } else if (r.outcome === "pause") {
          // pause() records the rejected credentialId for credential reasons;
          // the whole queue is retained on invalid credentials/config.
          this.pause(r.reason);
        } else {
          const attempts = e.attempts + 1;
          this.counters.retries += 1;
          this.counters.lastRetryReason = r.reason;
          this.counters.lastRetryMs = nowMs;
          const wait = r.retryAfterMs ?? backoffMs(attempts, this.cfg.rand);
          this.cfg.outbox.scheduleRetry(e.id, attempts, nowMs + wait);
        }
      }
    }
    persistCounters(this.cfg.stateFile, this.counters);
  }

  snapshot(): WorkerCounters {
    return { ...this.counters };
  }
  pendingCount(): number {
    return this.cfg.outbox.counts().pending;
  }
}
