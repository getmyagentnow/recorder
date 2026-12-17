// GMAN cloud ingest as a sink. Records go to /v1/dev/ingest/batch, up to 100
// per request; the gateway's per-IP limit counts requests, so one record per
// POST held a busy session back by minutes. A gateway without the batch route
// (404/405, or a 413 from its 12 KB global body cap) gets the original
// one-POST-per-record path, with the same response classification and the
// same internally enforced cloud gate, and batch is retried later.

import type { ActivityEnvelope, ActivitySink, SinkHealth, SinkOutcome, SinkResult } from "@gman-ai/activity-core";
import { postBatch, postEnvelope, classifyTarget, type Fetcher, type IngestTarget, type PostEnvelope } from "../ingest-client";
import { classifyResponse } from "../response-policy";

const OUTCOME = { acknowledged: "ack", quarantine: "reject", pause_worker: "pause", retry: "retry" } as const;

/** Gateway batch limits (mirrors services/gateway BATCH_MAX_EVENTS / BATCH_MAX_BYTES, with headroom on bytes). */
export const GATEWAY_BATCH_MAX_EVENTS = 100;
export const GATEWAY_BATCH_MAX_BYTES = 900 * 1024;
/** Full batches in a row that must go through before trying twice the size again. */
const GROW_AFTER = 4;
/** After the gateway shows it has no batch route, how long to use single posts before trying again. */
export const BATCH_RECHECK_MS = 10 * 60 * 1000;

/** Per-item batch status -> sink outcome. Unknown statuses retry rather than discard data. */
const ITEM: Record<string, { outcome: SinkOutcome; reason: string }> = {
  accepted: { outcome: "ack", reason: "http_200" },
  duplicate: { outcome: "duplicate", reason: "duplicate" },
  activity_contract_unsupported: { outcome: "pause", reason: "incompatible_activity_contract" },
  envelope_unsupported: { outcome: "pause", reason: "incompatible_envelope" },
  internal_error: { outcome: "retry", reason: "batch_internal_error" },
  agent_activity_disabled: { outcome: "retry", reason: "batch_agent_activity_disabled" },
  event_id_conflict: { outcome: "reject", reason: "http_422" },
  event_too_large: { outcome: "reject", reason: "http_413" },
  invalid_envelope: { outcome: "reject", reason: "http_400" },
  unsupported_payload_type: { outcome: "reject", reason: "http_400" },
  coordinate_mismatch: { outcome: "reject", reason: "http_400" },
  invalid_payload: { outcome: "reject", reason: "http_400" },
  invalid_event_id: { outcome: "reject", reason: "http_400" },
  invalid_session_id: { outcome: "reject", reason: "http_400" },
  invalid_trace_id: { outcome: "reject", reason: "http_400" },
};

function toPost(e: ActivityEnvelope): PostEnvelope {
  return { session_id: e.session_id, payload_type: "AGENT_ACTIVITY", payload: e.activity };
}

/** Split into request-sized groups by count and serialized size. A single oversized record goes alone. */
export function chunkForBatch(batch: readonly ActivityEnvelope[], maxEvents = GATEWAY_BATCH_MAX_EVENTS, maxBytes = GATEWAY_BATCH_MAX_BYTES): ActivityEnvelope[][] {
  const out: ActivityEnvelope[][] = [];
  let cur: ActivityEnvelope[] = [];
  let bytes = 0;
  for (const e of batch) {
    const size = Buffer.byteLength(JSON.stringify(toPost(e)), "utf8") + 1;
    if (cur.length > 0 && (cur.length >= maxEvents || bytes + size > maxBytes)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(e);
    bytes += size;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

export interface GatewaySinkOptions {
  id?: string;
  /** Clock for the batch re-check window. */
  now?: () => number;
}

export class GatewaySink implements ActivitySink {
  readonly id: string;
  readonly maxBatch = GATEWAY_BATCH_MAX_EVENTS;
  private readonly now: () => number;
  /** Until this time, deliver one record per POST (the gateway lacks the batch route). */
  private singleUntilMs = 0;
  /**
   * Records per request. Halved when a request dies without an answer from the gateway (a
   * timeout, a dropped connection, a proxy giving up), because the same size could be cut off
   * every time. Doubled again as batches go through, so an outage doesn't leave it small.
   */
  private batchSize = GATEWAY_BATCH_MAX_EVENTS;
  private streak = 0;
  /** The latest batch request was cut off. */
  private cutOff = false;

  constructor(
    private readonly target: IngestTarget,
    private readonly fetcher: Fetcher,
    private readonly env?: NodeJS.ProcessEnv,
    idOrOptions?: string | GatewaySinkOptions
  ) {
    const opts = typeof idOrOptions === "string" ? { id: idOrOptions } : (idOrOptions ?? {});
    // Origin only: the id is non-secret and stable for a given destination.
    this.id = opts.id ?? `gateway:${classifyTarget(target.baseUrl).url.origin}`;
    this.now = opts.now ?? Date.now;
  }

  async deliver(batch: readonly ActivityEnvelope[]): Promise<SinkResult[]> {
    const out: SinkResult[] = [];
    this.cutOff = false;
    for (const chunk of chunkForBatch(batch, this.batchSize)) {
      const results = this.now() < this.singleUntilMs ? await this.deliverSingly(chunk) : await this.deliverBatch(chunk);
      out.push(...results);
      if (results.some((r) => r.outcome === "pause") || results.length < chunk.length) break;
      if (this.cutOff) {
        // Leave the rest for a later, smaller request.
        const { reason } = results[0];
        for (const e of batch.slice(out.length)) out.push({ event_id: e.event_id, outcome: "retry", reason });
        break;
      }
    }
    return out;
  }

  private async deliverBatch(chunk: readonly ActivityEnvelope[]): Promise<SinkResult[]> {
    const res = await postBatch(this.target, chunk.map(toPost), this.fetcher, this.env);
    const s = res.status;
    if (s === 404 || s === 405 || s === 413) {
      // No batch route here (an older gateway's 12 KB body cap answers 413 first).
      this.singleUntilMs = this.now() + BATCH_RECHECK_MS;
      return this.deliverSingly(chunk);
    }
    if (s === 200) {
      const parsed = parseItems(res.body);
      if (parsed) {
        if (chunk.length >= this.batchSize && ++this.streak >= GROW_AFTER) {
          this.batchSize = Math.min(GATEWAY_BATCH_MAX_EVENTS, this.batchSize * 2);
          this.streak = 0;
        }
        return chunk.map((e, i) => {
          const status = parsed.get(i);
          const m = status !== undefined ? ITEM[status] : undefined;
          return { event_id: e.event_id, ...(m ?? { outcome: "retry" as const, reason: status !== undefined ? "batch_unknown_status" : "batch_missing_result" }) };
        });
      }
      return chunk.map((e) => ({ event_id: e.event_id, outcome: "retry" as const, reason: "batch_unreadable_reply" }));
    }
    if (res.timeout || res.networkError || s === 408 || s === 502 || s === 504) {
      this.batchSize = Math.max(1, Math.floor(this.batchSize / 2));
      this.streak = 0;
      this.cutOff = true;
    }
    // Whole-request answers (gate, network, 401/403, typed 409, 429, 5xx) apply to every record.
    const c = classifyResponse({ status: s, headers: res.headers, networkError: res.networkError, timeout: res.timeout, gateBlocked: res.gateBlocked, code: typedCode(res.body) });
    const outcome = OUTCOME[c.disposition];
    // Only a per-item result can settle a record. Any other answer (400, a bare 204 or 409, a
    // redirect) says nothing about the individual records, so ask for each on its own.
    if (outcome === "ack" || outcome === "reject") return this.deliverSingly(chunk);
    if (outcome === "pause") return [{ event_id: chunk[0].event_id, outcome, reason: c.reason }];
    return chunk.map((e) => ({ event_id: e.event_id, outcome, reason: c.reason, ...(c.retryAfterMs !== undefined ? { retryAfterMs: c.retryAfterMs } : {}) }));
  }

  private async deliverSingly(chunk: readonly ActivityEnvelope[]): Promise<SinkResult[]> {
    const out: SinkResult[] = [];
    for (const e of chunk) {
      const res = await postEnvelope(this.target, toPost(e), this.fetcher, this.env);
      const c = classifyResponse(res);
      const outcome = c.reason === "duplicate_409" ? "duplicate" : OUTCOME[c.disposition];
      out.push({ event_id: e.event_id, outcome, reason: c.reason, ...(c.retryAfterMs !== undefined ? { retryAfterMs: c.retryAfterMs } : {}) });
      if (outcome === "pause") break; // the rest of the batch stays queued
    }
    return out;
  }

  async health(): Promise<SinkHealth> {
    return { ok: true, detail: `gateway ${classifyTarget(this.target.baseUrl).klass}` };
  }
}

function parseItems(body: string | undefined): Map<number, string> | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body) as { results?: Array<{ index?: unknown; status?: unknown }> };
    if (!Array.isArray(parsed?.results)) return null;
    const m = new Map<number, string>();
    for (const r of parsed.results) {
      if (typeof r?.index === "number" && typeof r.status === "string") m.set(r.index, r.status);
    }
    return m;
  } catch {
    return null;
  }
}

function typedCode(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const code = (JSON.parse(body) as { code?: unknown })?.code;
    return typeof code === "string" && code.length <= 64 ? code : undefined;
  } catch {
    return undefined;
  }
}
