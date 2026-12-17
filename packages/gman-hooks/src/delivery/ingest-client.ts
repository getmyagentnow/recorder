// Ingest client with an internally-ENFORCED cloud-delivery gate. Target
// classification is derived from the parsed URL, never from a caller boolean.
// When cloud forwarding is disabled, only a validated loopback destination is
// permitted. The real fetcher sets manual redirect handling, an abort timeout,
// response caps, and only sends the credential to the approved HTTPS origin.

import http from "http";
import https from "https";
import { URL } from "url";
import type { RawResponse } from "./response-policy";
import { cloudForwardingEnabled } from "../config";
import { classifyHost, type TargetClass } from "../config/gateway-origin";

export interface IngestTarget {
  baseUrl: string;
  /** Bearer token; never logged/persisted. Sent only to the approved origin. */
  apiKey?: string;
}

export interface PostEnvelope {
  session_id: string;
  agent_id?: string; // omitted in 2A (server-owned in 2B)
  trace_id?: string;
  payload_type: "AGENT_ACTIVITY";
  payload: unknown;
}

export type { TargetClass };

/** Classify strictly from the parsed URL — no caller assertion is trusted (shared classifier). */
export function classifyTarget(baseUrl: string): { klass: TargetClass; url: URL } {
  const url = new URL(baseUrl);
  return { klass: classifyHost(url.hostname), url };
}

export function assertDeliveryAllowed(baseUrl: string, env: NodeJS.ProcessEnv = process.env): TargetClass {
  const { klass } = classifyTarget(baseUrl);
  if (klass === "external" && !cloudForwardingEnabled(env)) {
    throw new Error(
      "cloud forwarding is disabled: only a loopback target is permitted (set GMAN_ENABLE_CLOUD_FORWARDING=1 to enable)"
    );
  }
  return klass;
}

export type Fetcher = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; timeoutMs: number }
) => Promise<{ status: number; headers?: Record<string, string | undefined>; body?: string }>;

/** Real Node fetcher: manual redirects (never followed), abort timeout, body cap. */
export const nodeFetcher: Fetcher = (urlStr, init) =>
  new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(
      url,
      { method: init.method, headers: init.headers, timeout: init.timeoutMs },
      (res) => {
        const status = res.statusCode ?? 0;
        const headers = res.headers as Record<string, string | undefined>;
        // Redirects are not followed (credentials must not travel to a new origin).
        let received = 0;
        let settled = false;
        // The body is retained up to the same 64KB cap: typed rejection codes
        // need the head, and a batch reply carries one result per record.
        const HEAD_MAX = 64 * 1024;
        let bodyHead = "";
        const done = () => {
          if (settled) return;
          settled = true;
          resolve({ status, headers, body: bodyHead });
        };
        res.on("data", (c: Buffer) => {
          received += c.length;
          if (bodyHead.length < HEAD_MAX) bodyHead += c.toString("utf8", 0, Math.min(c.length, HEAD_MAX - bodyHead.length));
          if (received > 64 * 1024) {
            res.destroy(); // response body cap — still a terminal result
            done();
          }
        });
        res.on("end", done);
        res.on("close", done); // settle even if destroyed by the body cap
        res.on("error", done);
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(init.body);
  });

/** Raw result of a batch POST: the HTTP status plus the response body head, for per-item results. */
export interface RawBatchResponse {
  status: number;
  headers?: Record<string, string | undefined>;
  body?: string;
  networkError?: boolean;
  timeout?: boolean;
  gateBlocked?: string;
}

/**
 * POST up to the gateway's batch limit of envelopes to /v1/dev/ingest/batch.
 * Same cloud gate, origin-bound credential and fetcher as postEnvelope.
 */
export async function postBatch(
  target: IngestTarget,
  envelopes: readonly PostEnvelope[],
  fetcher: Fetcher,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 30000
): Promise<RawBatchResponse> {
  let klass: TargetClass;
  try {
    klass = assertDeliveryAllowed(target.baseUrl, env);
  } catch (e) {
    return { status: 0, gateBlocked: (e as Error).message };
  }
  const { url } = classifyTarget(target.baseUrl);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (target.apiKey && (klass === "external" ? url.protocol === "https:" : true)) {
    headers["Authorization"] = `Bearer ${target.apiKey}`;
  }
  try {
    const res = await fetcher(`${target.baseUrl}/v1/dev/ingest/batch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ events: envelopes }),
      timeoutMs,
    });
    return { status: res.status, headers: res.headers, body: res.body };
  } catch (e) {
    const msg = String((e as Error)?.message ?? "");
    return { status: 0, networkError: !msg.includes("timeout"), timeout: msg.includes("timeout") };
  }
}

export async function postEnvelope(
  target: IngestTarget,
  envelope: PostEnvelope,
  fetcher: Fetcher,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 10000
): Promise<RawResponse> {
  let klass: TargetClass;
  try {
    klass = assertDeliveryAllowed(target.baseUrl, env);
  } catch (e) {
    return { status: 0, networkError: true, timeout: false, gateBlocked: (e as Error).message } as RawResponse;
  }
  const { url } = classifyTarget(target.baseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-GMAN-Session-Id": envelope.session_id,
  };
  // Credential is bound to the approved origin only.
  if (target.apiKey && (klass === "external" ? url.protocol === "https:" : true)) {
    headers["Authorization"] = `Bearer ${target.apiKey}`;
  }
  try {
    const res = await fetcher(`${target.baseUrl}/v1/dev/ingest`, { method: "POST", headers, body: JSON.stringify(envelope), timeoutMs });
    // Surface the gateway's typed rejection code (bounded body head, JSON only)
    // so the response policy can scope failures per coordinate — an HTML body
    // or unparseable payload yields no code, never a guess.
    let code: string | undefined;
    if (typeof res.body === "string" && res.body.length > 0) {
      try {
        const parsed = JSON.parse(res.body);
        if (typeof parsed?.code === "string" && parsed.code.length <= 64) code = parsed.code;
      } catch {
        /* no typed code */
      }
    }
    return { status: res.status, headers: res.headers, ...(code !== undefined ? { code } : {}) };
  } catch (e) {
    const msg = String((e as Error)?.message ?? "");
    return { status: 0, networkError: !msg.includes("timeout"), timeout: msg.includes("timeout") };
  }
}
