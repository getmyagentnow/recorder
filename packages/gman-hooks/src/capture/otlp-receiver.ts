// Loopback-only OTLP/HTTP receiver. Binds 127.0.0.1 only; streaming gunzip that aborts the instant the
// decompressed cap is crossed (no full-body expansion, so no compression bomb); and it never returns 2xx unless
// what it accepted is in the journal.
//
// A request larger than one journal frame is split into several valid OTLP requests and stored as one batch
// (otlp-split.ts, appendBatchSafe), all or nothing. Responses follow OTLP/HTTP: 200 when stored, with
// `partialSuccess` if some records were too large to store; 503 + Retry-After when the journal is busy or failing,
// which the exporter retries; 400/413 only for data that can never be stored. Every outcome that loses or defers
// data is reported through `onOutcome`, so `gman doctor` can say so.

import http from "http";
import zlib from "zlib";
import { createHash, timingSafeEqual } from "crypto";
import { appendRecordSafe, appendBatchSafe } from "../journal/writer";
import { splitOtlpBody } from "./otlp-split";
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
  /** Data that was refused for good ("lost") or told to come back later ("retry"), with why and how many records. */
  onOutcome?: (o: ReceiverOutcome) => void;
  /** How long a request waits for the journal lock before answering 503. */
  journalLockWaitMs?: number;
}

export type ReceiverOutcome =
  | { outcome: "lost"; kind: CaptureSourceKind; reason: "too_large" | "bad_gzip" | "unreadable" | "record_too_large"; records?: number }
  | { outcome: "retry"; kind: CaptureSourceKind; reason: "journal_busy" | "journal_error" };

const slotFp = (s: string): string => "sha256:" + createHash("sha256").update(s, "utf8").digest("hex");

function pathKind(url: string | undefined): CaptureSourceKind | null {
  if (!url) return null;
  if (url.startsWith("/v1/logs")) return "otlp-logs";
  if (url.startsWith("/v1/traces")) return "otlp-traces";
  return null;
}

const REJECTED_FIELD = { "otlp-logs": "rejectedLogRecords", "otlp-traces": "rejectedSpans" } as const;

export function createOtlpReceiver(opts: OtlpReceiverOptions): http.Server {
  const maxFrame = opts.maxFrameBytes ?? 256 * 1024;
  // A body up to this size fits one frame with room for the frame header; larger ones are split.
  const singleFrameBody = maxFrame - 4096;
  const bodyCap = opts.maxDecompressedBytes;

  const server = http.createServer((req, res) => {
    const reply = (status: number, body = "{}", headers: Record<string, string> = {}) => {
      if (!res.headersSent) res.writeHead(status, { "Content-Type": "application/json", ...headers });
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
    const outcome = (o: ReceiverOutcome) => {
      try { opts.onOutcome?.(o); } catch { /* reporting never fails a request */ }
    };
    const fail = (status: number, msg: string, lost?: ReceiverOutcome) => {
      if (done) return;
      done = true;
      try { gunzip?.destroy(); } catch { /* noop */ }
      if (lost) outcome(lost);
      reply(status, `{"error":"${msg}"}`);
      req.destroy();
    };

    const onOut = (c: Buffer) => {
      outBytes += c.length;
      if (outBytes > bodyCap) return fail(413, "decompressed_cap", { outcome: "lost", kind: kind!, reason: "too_large" }); // streaming abort
      chunks.push(c);
    };

    if (gunzip) {
      gunzip.on("data", onOut);
      gunzip.on("error", () => fail(400, "gunzip", { outcome: "lost", kind: kind!, reason: "bad_gzip" }));
      req.on("data", (c: Buffer) => {
        compressed += c.length;
        if (compressed > opts.maxCompressedBytes) return fail(413, "compressed_cap", { outcome: "lost", kind: kind!, reason: "too_large" });
        if (!done) gunzip.write(c);
      });
      req.on("end", () => { if (!done) gunzip.end(); });
      gunzip.on("end", () => finish());
    } else {
      req.on("data", (c: Buffer) => {
        compressed += c.length;
        if (compressed > opts.maxCompressedBytes) return fail(413, "compressed_cap", { outcome: "lost", kind: kind!, reason: "too_large" });
        onOut(c);
      });
      req.on("end", () => finish());
    }
    // The client went away mid-request; it sees a connection error and retries, so nothing is lost here.
    req.on("error", () => fail(400, "req_error"));

    function finish(): void {
      if (done) return;
      done = true;
      const body = Buffer.concat(chunks, outBytes);
      const retry = (reason: "journal_busy" | "journal_error", afterS: number) => {
        outcome({ outcome: "retry", kind: kind!, reason });
        reply(503, `{"error":"${reason}"}`, { "Retry-After": String(afterS) });
      };
      const stored = (parts: { kind: CaptureSourceKind; captureId: string; bytes: Buffer }[], rejected: number) => {
        for (const p of parts) opts.onPersisted?.(p.kind, p.captureId, p.bytes);
        if (matchedSlotFp) opts.onIngested?.(matchedSlotFp); // ingest-only proof channel
        if (!rejected) return reply(200);
        outcome({ outcome: "lost", kind: kind!, reason: "record_too_large", records: rejected });
        reply(200, JSON.stringify({ partialSuccess: { [REJECTED_FIELD[kind as keyof typeof REJECTED_FIELD] ?? "rejectedLogRecords"]: rejected, errorMessage: "record larger than the recorder's journal frame" } }));
      };
      const tooLarge = (records: number) => {
        outcome({ outcome: "lost", kind: kind!, reason: "record_too_large", records });
        reply(413, '{"error":"record_too_large"}');
      };
      const lockWaitMs = opts.journalLockWaitMs;

      // Fits one frame: stored as received, byte for byte.
      if (body.length <= singleFrameBody) {
        appendRecordSafe(opts.journalPath, opts.nodeNs, kind!, body, { originalBytes: body.length, truncated: false, atMs: opts.now(), maxFrameBytes: maxFrame, ...(lockWaitMs != null ? { lockWaitMs } : {}) })
          .then((result) => {
            if (result.rejected === "lock") return retry("journal_busy", 1);
            if (result.rejected) return tooLarge(1); // can't happen at this size; deterministic, so never ask for a retry
            stored([{ kind: kind!, captureId: result.capture_id, bytes: body }], 0);
          })
          .catch(() => retry("journal_error", 5));
        return;
      }

      // Larger: split into valid OTLP requests and store them as one all-or-nothing batch.
      const split = splitOtlpBody(kind!, body, singleFrameBody);
      if (!split) {
        outcome({ outcome: "lost", kind: kind!, reason: "unreadable" });
        return reply(400, '{"error":"unreadable_body"}');
      }
      if (!split.parts.length) return tooLarge(split.rejectedRecords);
      appendBatchSafe(opts.journalPath, opts.nodeNs, kind!, split.parts, { atMs: opts.now(), maxFrameBytes: maxFrame, ...(lockWaitMs != null ? { lockWaitMs } : {}) })
        .then((result) => {
          if (result.rejected === "lock") return retry("journal_busy", 1);
          if (result.rejected) return tooLarge(split.totalRecords);
          stored(split.parts.map((bytes, i) => ({ kind: kind!, captureId: result.capture_ids[i], bytes })), split.rejectedRecords);
        })
        .catch(() => retry("journal_error", 5));
    }
  });
  return server;
}
