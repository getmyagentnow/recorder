// Loopback-only OTLP/HTTP receiver. Binds 127.0.0.1 only; streaming
// gunzip that aborts the instant the decompressed cap is crossed (no full-body
// expansion → no compression bomb); one coherent maximum shared with the
// journal frame limit; and it never returns 2xx unless a journal frame was
// actually persisted.

import http from "http";
import zlib from "zlib";
import { createHash, timingSafeEqual } from "crypto";
import { appendRecordSafe } from "../journal/writer";
import type { CaptureSourceKind } from "../types";

/** Constant-time comparison; hashing first gives both sides the same length. */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export interface OtlpReceiverOptions {
  host?: "127.0.0.1";
  port: number;
  journalPath: string;
  nodeNs: string;
  maxCompressedBytes: number;
  /** Must be <= journal frame payload capacity; the receiver enforces this. */
  maxDecompressedBytes: number;
  /** The journal's max frame size — the receiver keeps its body cap under this. */
  maxFrameBytes?: number;
  now: () => number;
  /** Accepted local secret(s). An array enables dual-slot acceptance during rotation. */
  localSecret?: string | string[];
  onPersisted?: (kind: CaptureSourceKind, captureId: string, bytes: Buffer) => void;
  /**
   * Invoked only for requests that passed auth and were actually persisted to
   * the journal (a 200), with the sha256 fingerprint of the matched slot.
   * Auth-only probes (e.g. an unsupported content-type after a valid secret)
   * never reach this — the proof channel is structurally ingest-only.
   */
  onIngested?: (slotFingerprint: string) => void;
}

const slotFp = (s: string): string => "sha256:" + createHash("sha256").update(s, "utf8").digest("hex");

function pathKind(url: string | undefined): CaptureSourceKind | null {
  if (!url) return null;
  if (url.startsWith("/v1/logs")) return "otlp-logs";
  if (url.startsWith("/v1/traces")) return "otlp-traces";
  return null;
}

export function createOtlpReceiver(opts: OtlpReceiverOptions): http.Server {
  const maxFrame = opts.maxFrameBytes ?? 256 * 1024;
  // Coherent limit: the largest body we accept must fit in one journal
  // frame, leaving headroom for the frame header. If a caller set a larger
  // decompressed cap, clamp it down so we never accept what we can't store.
  const bodyCap = Math.min(opts.maxDecompressedBytes, maxFrame - 4096);

  const server = http.createServer((req, res) => {
    const reply = (status: number, body = "{}") => {
      if (!res.headersSent) res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body);
    };
    if (req.method !== "POST") return reply(405);
    let matchedSlotFp: string | null = null;
    if (opts.localSecret != null) {
      const accepted = Array.isArray(opts.localSecret) ? opts.localSecret : [opts.localSecret];
      const presented = req.headers["x-gman-local-secret"];
      const match = typeof presented === "string" ? accepted.find((s) => sameSecret(s, presented)) : undefined;
      if (match === undefined) return reply(401, '{"error":"local_secret"}');
      matchedSlotFp = slotFp(match);
    }
    const kind = pathKind(req.url);
    if (!kind) return reply(404);
    const ct = String(req.headers["content-type"] ?? "");
    if (ct !== "" && !ct.includes("application/json")) return reply(415, '{"error":"content_type"}');

    const enc = String(req.headers["content-encoding"] ?? "");
    const gunzip = enc.includes("gzip") ? zlib.createGunzip() : null;

    const chunks: Buffer[] = [];
    let outBytes = 0;
    let compressed = 0;
    let done = false;
    const fail = (status: number, msg: string) => {
      if (done) return;
      done = true;
      try { gunzip?.destroy(); } catch { /* noop */ }
      reply(status, `{"error":"${msg}"}`);
      req.destroy();
    };

    const onOut = (c: Buffer) => {
      outBytes += c.length;
      if (outBytes > bodyCap) return fail(413, "decompressed_cap"); // streaming abort
      chunks.push(c);
    };

    if (gunzip) {
      gunzip.on("data", onOut);
      gunzip.on("error", () => fail(400, "gunzip"));
      req.on("data", (c: Buffer) => {
        compressed += c.length;
        if (compressed > opts.maxCompressedBytes) return fail(413, "compressed_cap");
        if (!done) gunzip.write(c);
      });
      req.on("end", () => { if (!done) gunzip.end(); });
      gunzip.on("end", () => finish());
    } else {
      req.on("data", (c: Buffer) => {
        compressed += c.length;
        if (compressed > opts.maxCompressedBytes) return fail(413, "compressed_cap");
        onOut(c);
      });
      req.on("end", () => finish());
    }
    req.on("error", () => fail(400, "req_error"));

    function finish(): void {
      if (done) return;
      done = true;
      const body = Buffer.concat(chunks, outBytes);
      // Persist (serialized) before acking; if the journal rejects, don't return 200.
      appendRecordSafe(opts.journalPath, opts.nodeNs, kind!, body, {
        originalBytes: body.length,
        truncated: false,
        atMs: opts.now(),
        maxFrameBytes: maxFrame,
      })
        .then((result) => {
          if (result.rejected) return reply(507, `{"error":"${result.rejected === "lock" ? "lock" : "frame_rejected"}"}`); // no silent 200
          opts.onPersisted?.(kind!, result.capture_id, body);
          if (matchedSlotFp) opts.onIngested?.(matchedSlotFp); // ingest-only proof channel
          reply(200);
        })
        .catch(() => reply(507, '{"error":"persist"}'));
    }
  });
  return server;
}
