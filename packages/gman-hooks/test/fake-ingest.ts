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
}

export class FakeIngest {
  posts: RecordedPost[] = [];
  private seen = new Set<string>();
  private calls = 0;

  constructor(private readonly opts: FakeIngestOptions = {}) {}

  get callCount(): number {
    return this.calls;
  }

  fetcher: Fetcher = async (_url, init) => {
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
}
