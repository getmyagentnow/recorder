// Version-pinned adapter: Claude Code 2.1.x hook payloads (observed 2.1.167).
// Accepts either the probe spool wrapper {recv_ms, argv_event, input} or a
// bare hook payload object (the shape delivered on hook stdin).
//
// Hook JSON arrays honor the same shared logical-record budget and
// per-record byte cap as the OTLP adapters.

import type { HookRecord, QuarantineRecord, SourceMeta } from "../../schema/source-records";
import type { Limits } from "../../normalize/limits";
import { overRecordBytes, recordBytes, RecordBudget, recordLimitMarker } from "../../normalize/budget";

interface AdapterOutput {
  records: HookRecord[];
  quarantined: QuarantineRecord[];
}

export function parseHookObject(
  obj: unknown,
  meta: SourceMeta,
  recordIndex: number
): HookRecord | QuarantineRecord {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return {
      kind: "quarantine",
      reason: "invalid_shape",
      byte_length: 0,
      capture_id: meta.capture_id,
      record_index: recordIndex,
    };
  }
  const o = obj as Record<string, unknown>;
  const wrapped = o.input !== undefined && o.input !== null && typeof o.input === "object";
  const payload = wrapped ? (o.input as Record<string, unknown>) : o;
  const eventName =
    typeof payload.hook_event_name === "string" ? payload.hook_event_name : "unknown";
  if (eventName === "unknown" && !wrapped) {
    return {
      kind: "quarantine",
      reason: "invalid_shape",
      byte_length: 0,
      capture_id: meta.capture_id,
      record_index: recordIndex,
    };
  }
  const recvMs = wrapped && typeof o.recv_ms === "number" ? o.recv_ms : meta.observed_at_ms;
  return {
    kind: "hook",
    event_name: eventName,
    payload,
    received_at_ms: recvMs,
    capture_id: meta.capture_id,
    record_index: recordIndex,
  };
}

/** Parse a batch of already-parsed hook objects (trusted boundary) under the shared record budget. */
export function parseHookObjects(
  objs: unknown[],
  meta: SourceMeta,
  limits: Limits,
  sharedBudget?: RecordBudget
): AdapterOutput {
  const records: HookRecord[] = [];
  const quarantined: QuarantineRecord[] = [];
  const budget = sharedBudget ?? new RecordBudget(limits.maxRecordCount);
  let index = 0;

  for (const obj of objs) {
    if (!budget.take()) {
      index++; // count cap — keep counting the excess, O(1) per item
      continue;
    }
    const idx = index++;
    if (overRecordBytes(obj, limits)) {
      quarantined.push({ kind: "quarantine", reason: "oversized", byte_length: recordBytes(obj), capture_id: meta.capture_id, record_index: idx });
      continue;
    }
    const r = parseHookObject(obj, meta, idx);
    if (r.kind === "hook") records.push(r);
    else quarantined.push(r);
  }
  const m = recordLimitMarker(budget, meta.capture_id, index++);
  if (m) quarantined.push(m);
  return { records, quarantined };
}
