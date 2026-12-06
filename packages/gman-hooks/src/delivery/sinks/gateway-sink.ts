// GMAN cloud ingest as a sink. This is the pre-existing delivery path moved
// behind the sink seam unchanged: one POST per record to /v1/dev/ingest, with
// the same response classification and the same internally enforced cloud gate.

import type { ActivityEnvelope, ActivitySink, SinkHealth, SinkResult } from "@gman-ai/activity-core";
import { postEnvelope, classifyTarget, type Fetcher, type IngestTarget } from "../ingest-client";
import { classifyResponse } from "../response-policy";

const OUTCOME = { acknowledged: "ack", quarantine: "reject", pause_worker: "pause", retry: "retry" } as const;

export class GatewaySink implements ActivitySink {
  readonly id: string;

  constructor(
    private readonly target: IngestTarget,
    private readonly fetcher: Fetcher,
    private readonly env?: NodeJS.ProcessEnv,
    id?: string
  ) {
    // Origin only: the id is non-secret and stable for a given destination.
    this.id = id ?? `gateway:${classifyTarget(target.baseUrl).url.origin}`;
  }

  async deliver(batch: readonly ActivityEnvelope[]): Promise<SinkResult[]> {
    const out: SinkResult[] = [];
    for (const e of batch) {
      const res = await postEnvelope(this.target, { session_id: e.session_id, payload_type: "AGENT_ACTIVITY", payload: e.activity }, this.fetcher, this.env);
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
