// Turns resolved sink config into sink instances, and names each sink's
// worker-state file. Shared by the daemon and by the recorder's status/doctor
// so both agree on where per-sink pause state lives.

import path from "path";
import type { ActivityEnvelope, ActivitySink, SinkHealth, SinkResult } from "@gman-ai/activity-core";
import type { ResolvedSink } from "../../config/runtime-config";
import type { Fetcher, IngestTarget } from "../ingest-client";
import { GatewaySink } from "./gateway-sink";
import { LocalFileSink } from "./local-file-sink";
import { PostgresSink } from "./postgres-sink";

/** A configured sink that can't run yet. Every delivery pauses its worker with the reason. */
export class UnavailableSink implements ActivitySink {
  constructor(readonly id: string, private readonly reason: string) {}
  async deliver(batch: readonly ActivityEnvelope[]): Promise<SinkResult[]> {
    return batch.map((e) => ({ event_id: e.event_id, outcome: "pause" as const, reason: this.reason }));
  }
  async health(): Promise<SinkHealth> {
    return { ok: false, detail: this.reason };
  }
}

export interface SinkContext {
  root: string;
  target: IngestTarget;
  fetcher: Fetcher;
  env?: NodeJS.ProcessEnv;
}

export function buildSink(spec: ResolvedSink, ctx: SinkContext): ActivitySink {
  switch (spec.type) {
    case "file":
      return new LocalFileSink(path.join(ctx.root, "sessions"), spec.id);
    case "gateway":
      return new GatewaySink(ctx.target, ctx.fetcher, ctx.env, spec.id);
    case "postgres":
      return new PostgresSink({ id: spec.id, url: spec.url, schema: spec.schema });
    case "unavailable":
      return new UnavailableSink(spec.id, spec.reason);
  }
}

/**
 * Where a sink's worker keeps its pause state and counters. The sink that owns
 * single-sink history keeps the original worker-state.json, so a pause or
 * counters from before several sinks carry over.
 */
export function workerStateFile(root: string, sinkId: string | undefined, legacySink?: string): string {
  if (sinkId === undefined || sinkId === legacySink) return path.join(root, "worker-state.json");
  return path.join(root, `worker-state.${sinkId}.json`);
}
