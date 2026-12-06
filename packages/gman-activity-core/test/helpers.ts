import fs from "fs";
import path from "path";
import {
  ingestCapture,
  normalizeAll,
  type SourceRecord,
  type NormalizedSession,
  type NormalizedBatch,
  type CaptureMeta,
} from "../src";

export const FIXTURES = path.join(__dirname, "fixtures");
export const SESSION_CAPTURE = path.join(FIXTURES, "session-capture");
export const PROBE_SAMPLES = path.join(FIXTURES, "probe-samples");

export interface NamedCapture {
  name: string;
  raw: string;
  meta: CaptureMeta;
}

/** Load the full sanitized probe-session capture with logical capture ids. */
export function loadSessionCaptures(): NamedCapture[] {
  const out: NamedCapture[] = [];
  for (const f of fs.readdirSync(SESSION_CAPTURE).sort()) {
    const raw = fs.readFileSync(path.join(SESSION_CAPTURE, f), "utf8");
    const name = f.replace(/\.(json|ndjson)$/, "");
    if (f.startsWith("otel-logs-")) {
      out.push({ name, raw, meta: { capture_id: name, source_kind: "otlp-logs" } });
    } else if (f.startsWith("otel-traces-")) {
      out.push({ name, raw, meta: { capture_id: name, source_kind: "otlp-traces" } });
    } else if (f.endsWith(".ndjson")) {
      out.push({ name, raw, meta: { capture_id: name, source_kind: "hook-ndjson" } });
    }
  }
  return out;
}

export function ingestAll(captures: NamedCapture[]): SourceRecord[] {
  const records: SourceRecord[] = [];
  for (const c of captures) records.push(...ingestCapture(c.raw, c.meta));
  return records;
}

export const MAIN_SESSION_ID = "521ea96f-f8f1-4ed0-9967-bb781846871a";

/** The probe capture contains the main session and the subagent's child session. */
export function normalizeFullBatch(): NormalizedBatch {
  return normalizeAll(ingestAll(loadSessionCaptures()));
}

export function normalizeFullSession(): NormalizedSession {
  const batch = normalizeFullBatch();
  const main = batch.sessions.find((s) => s.source.source_session_id === MAIN_SESSION_ID);
  if (!main) throw new Error("main probe session missing from batch");
  return main;
}
