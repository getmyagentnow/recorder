// Read-only disposition audit for doctor/status.
//
// The persisted cloud contract carries no disposition ledger — `NormalizationReport` is transient
// (produced by normalizeAll, discarded). To report the six semantic dispositions + correlation
// quality honestly, this audit re-derives them over the retained journal window: it rebuilds source
// records from the journal on disk (GC'd segments are already gone), partitions them into correlation
// Units (one api_request/assistant_response pair or one tool group per unit; everything else a
// singleton), admits units up to a unit cap, and normalizes each admitted unit.
//
// Boundedness is honest, not overstated:
//   - read + partition are O(retained journal), which is itself bounded by segment GC — not by the
//     cap. `recordsRead` reports that full cost.
//   - The cap bounds the number of units normalized (`unitsAudited`), never splitting a correlation
//     pair; excess whole units are excluded (`unitsExcluded`/`recordsExcluded`, `approximate=true`).
//
// Correlation quality (incomplete/ambiguous/uncheckable) is computed from the retained evidence +
// boundary via the shared classifier — so a retained response whose api_request was GC'd is
// `uncheckable`, exactly as the finality engine classifies it (normalizeAll alone cannot).

import { ingestCapture, normalizeAll, partitionUnits, classifyObservedEvent, type SourceRecord } from "@gman-ai/activity-core";
import { readFrom, zeroCursor } from "../journal/reader";
import { classifyResponseCorrelation } from "../capture/response-correlation";
import type { CaptureSourceKind } from "../types";

function sourceKind(kind: CaptureSourceKind): "hook-json" | "otlp-logs" | "otlp-traces" {
  return kind === "hook" ? "hook-json" : kind;
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function requestIdOf(r: SourceRecord): string | undefined {
  return r.kind === "otel-log" ? str((r as any).attrs?.["request_id"]) : undefined;
}

export interface DispositionAudit {
  dispositions: { mapped: number; auxiliary_joined: number; operational: number; meta_ignored: number; unsupported: number; malformed: number };
  correlation_quality: { incomplete: number; ambiguous: number; uncheckable: number };
  /** Source records materialized from the retained journal (the full read cost — not cap-bounded). */
  recordsRead: number;
  /** Records inside admitted units (contributed to the totals). */
  recordsAudited: number;
  /** Records inside units excluded by the unit cap. */
  recordsExcluded: number;
  /** Correlation/finality units admitted (bounded by the cap). */
  unitsAudited: number;
  /** Whole units excluded by the cap (never a split pair). */
  unitsExcluded: number;
  /** True when the cap excluded ≥1 whole unit; the breakdown is then a retained-window subset. */
  approximate: boolean;
  /** Retained-window scope, never a lifetime total. */
  scope: "retained_window";
}

const DEFAULT_MAX_UNITS = 20_000;

export function auditDispositions(journalBase: string, maxUnits: number = DEFAULT_MAX_UNITS): DispositionAudit {
  const dispositions = { mapped: 0, auxiliary_joined: 0, operational: 0, meta_ignored: 0, unsupported: 0, malformed: 0 };
  const correlation_quality = { incomplete: 0, ambiguous: 0, uncheckable: 0 };

  // Rebuild source records from the retained journal (read-only). This read is O(retained window).
  const src: SourceRecord[] = [];
  let lowestSegment = Infinity;
  const rr = readFrom(journalBase, zeroCursor());
  for (const jr of rr.records) {
    if (jr.segment < lowestSegment) lowestSegment = jr.segment;
    try {
      src.push(...ingestCapture(jr.payload, { capture_id: jr.header.capture_id, source_kind: sourceKind(jr.header.kind) }));
    } catch {
      /* ingest never throws on data; guard defensively and skip a hostile frame */
    }
  }
  // Boundary = lowest retained segment (0 = origin retained / no truncation). Empty journal → 0.
  const boundary = lowestSegment === Infinity ? 0 : lowestSegment;

  const units = partitionUnits(src);
  let recordsRead = src.length, recordsAudited = 0, recordsExcluded = 0, unitsAudited = 0, unitsExcluded = 0, approximate = false;
  for (const unit of units) {
    // The cap is measured in whole units, so many independent pairs in one heavy session are each
    // audited up to the cap (not excluded wholesale). A unit is admitted or excluded atomically —
    // never split, so a response is never falsely turned `unsupported` by truncation.
    if (unitsAudited >= maxUnits) { approximate = true; unitsExcluded += 1; recordsExcluded += unit.length; continue; }
    unitsAudited += 1;
    recordsAudited += unit.length;

    for (const s of normalizeAll(unit).sessions) {
      const d = s.report.dispositions;
      dispositions.mapped += d.mapped;
      dispositions.auxiliary_joined += d.auxiliary_joined;
      dispositions.operational += d.operational;
      dispositions.meta_ignored += d.meta_ignored;
      dispositions.unsupported += d.unsupported;
      dispositions.malformed += d.malformed;
    }

    // Correlation quality from retained evidence + boundary (produces uncheckable, which normalizeAll
    // cannot). Within a `llm:` unit every api_request shares the response's request_id; a response
    // whose request was GC'd sits alone → 0 candidates → boundary>0 → uncheckable.
    let candidates = 0;
    const responses: SourceRecord[] = [];
    for (const r of unit) {
      const fam = classifyObservedEvent(r).family;
      if (fam === "llm_request" && requestIdOf(r)) candidates += 1;
      else if (fam === "llm_response") responses.push(r);
    }
    for (const resp of responses) {
      const q = classifyResponseCorrelation(Boolean(requestIdOf(resp)), candidates, boundary);
      if (q !== "auxiliary_joined") correlation_quality[q] += 1; // matched responses are not a quality fact
    }
  }

  return { dispositions, correlation_quality, recordsRead, recordsAudited, recordsExcluded, unitsAudited, unitsExcluded, approximate, scope: "retained_window" };
}
