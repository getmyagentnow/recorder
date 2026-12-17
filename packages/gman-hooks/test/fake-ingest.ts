// A local fake GMAN ingest server + a programmable fetcher, used to test the
// delivery worker without the real gateway (approval sequencing gate).

import type { Fetcher } from "../src";

export interface RecordedPost {
  session_id: string;
  payload_type: string;
  event_id: string;
  activity: any;
}

export interface FakeIngestOptions {
  /** Return a status for the Nth call (0-based); default 200. */
  scriptStatus?: (callIndex: number, env: RecordedPost) => number;
  /** Headers to attach for a given call (e.g. Retry-After). */
  scriptHeaders?: (callIndex: number) => Record<string, string> | undefined;
  /** Simulate a network error for a given call. */
  scriptNetworkError?: (callIndex: number) => boolean;
  /** Enable in-memory idempotency by (session_id,event_id) → 409 on repeat. */
  idempotent?: boolean;
  /**
   * Serve /v1/dev/ingest/batch. Off by default: the fake then answers 404 there,
   * like a gateway that predates the batch route, without counting a call.
   */
  batch?: boolean;
  /** Batch mode: whole-request status for the Nth batch call (default 200). */
  batchStatus?: (batchIndex: number) => number;
  /** Batch mode: per-item status override by event_id (default accepted/duplicate). */
  itemStatus?: (eventId: string) => string | undefined;
  /** Batch mode: raw reply body override for the Nth batch call. */
  batchBody?: (batchIndex: number) => string | undefined;
}

export class FakeIngest {
  posts: RecordedPost[] = [];
  /** Batch mode: the event_ids of each batch request, in order. */
  batches: string[][] = [];
  /** Requests answered 404 on the batch route (batch mode off). */
  batchMisses = 0;
  private seen = new Set<string>();
  private calls = 0;

  constructor(private readonly opts: FakeIngestOptions = {}) {}

  get callCount(): number {
    return this.calls;
  }

  fetcher: Fetcher = async (url, init) => {
    if (url.endsWith("/v1/dev/ingest/batch")) return this.batchCall(init.body);
    const idx = this.calls++;
    if (this.opts.scriptNetworkError?.(idx)) throw new Error("simulated network error");
    const body = JSON.parse(init.body) as { session_id: string; payload_type: string; payload: any };
    const rec: RecordedPost = {
      session_id: body.session_id,
      payload_type: body.payload_type,
      event_id: body.payload?.event_id,
      activity: body.payload,
    };
    const scripted = this.opts.scriptStatus?.(idx, rec);
    if (scripted && scripted >= 300) {
      return { status: scripted, headers: this.opts.scriptHeaders?.(idx) };
    }
    if (this.opts.idempotent) {
      const key = `${rec.session_id}␟${rec.event_id}`;
      if (this.seen.has(key)) return { status: 409 };
      this.seen.add(key);
    }
    this.posts.push(rec);
    return { status: scripted ?? 200, headers: this.opts.scriptHeaders?.(idx) };
  };

  private batchCall(raw: string): { status: number; headers?: Record<string, string>; body?: string } {
    if (!this.opts.batch) {
      this.batchMisses++;
      return { status: 404 };
    }
    const bIdx = this.batches.length;
    const { events } = JSON.parse(raw) as { events: Array<{ session_id: string; payload_type: string; payload: any }> };
    this.batches.push(events.map((e) => e.payload?.event_id));
    const status = this.opts.batchStatus?.(bIdx) ?? 200;
    const override = this.opts.batchBody?.(bIdx);
    if (status !== 200) return { status, ...(override !== undefined ? { body: override } : {}) };
    if (override !== undefined) return { status, body: override };
    const results = events.map((e, index) => {
      const rec: RecordedPost = { session_id: e.session_id, payload_type: e.payload_type, event_id: e.payload?.event_id, activity: e.payload };
      const forced = this.opts.itemStatus?.(rec.event_id);
      if (forced) return { index, event_id: rec.event_id, status: forced };
      const key = `${rec.session_id}␟${rec.event_id}`;
      if (this.seen.has(key)) return { index, event_id: rec.event_id, status: "duplicate" };
      this.seen.add(key);
      this.posts.push(rec);
      return { index, event_id: rec.event_id, status: "accepted" };
    });
    return { status: 200, body: JSON.stringify({ results }) };
  }
}
