// Split an OTLP/HTTP JSON export into smaller, valid OTLP documents, each no larger than `maxPartBytes`.
//
// The journal stores a request in one frame, and frames are bounded so the reader's memory is. Claude Code's
// exporter can send a batch bigger than a frame, so the receiver splits it here instead of refusing it. Every part
// is a complete export request on its own: each record keeps its resource and scope, and records keep their order.
// A single record too large to fit even alone is the only thing dropped, and it is counted.
import type { CaptureSourceKind } from "../types";

const SHAPES = {
  "otlp-logs": { top: "resourceLogs", scope: "scopeLogs", leaf: "logRecords" },
  "otlp-traces": { top: "resourceSpans", scope: "scopeSpans", leaf: "spans" },
} as const;

export interface SplitResult {
  parts: Buffer[];
  /** Records (or, rarely, a block of unreadable containers) that couldn't fit in a part even alone. */
  rejectedRecords: number;
  totalRecords: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

interface Leaf {
  r: number; // resource index
  s: number; // scope index within the resource
  rec: unknown;
  bytes: number;
}

/** Null when the body isn't JSON in the export-request shape for `kind`; the caller decides what that means. */
export function splitOtlpBody(kind: CaptureSourceKind, body: Buffer, maxPartBytes: number): SplitResult | null {
  const shape = SHAPES[kind as keyof typeof SHAPES];
  if (!shape) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (!isObj(doc) || !Array.isArray(doc[shape.top])) return null;
  const resources = doc[shape.top] as unknown[];
  const scopesOf = (r: number): unknown[] | null => {
    const res = resources[r];
    return isObj(res) && Array.isArray(res[shape.scope]) ? (res[shape.scope] as unknown[]) : null;
  };
  const leavesOf = (sc: unknown): unknown[] | null => (isObj(sc) && Array.isArray(sc[shape.leaf]) ? (sc[shape.leaf] as unknown[]) : null);

  // Flatten to leaves, remembering where each came from. Empty containers carry nothing and are dropped. Malformed
  // ones are carried separately so a split request still holds everything readable-or-not that the original did;
  // normalization quarantines what it can't read, as it would have for an unsplit request.
  const leaves: Leaf[] = [];
  const odd: unknown[] = [];
  for (let r = 0; r < resources.length; r++) {
    const scopes = scopesOf(r);
    if (!scopes) {
      odd.push(resources[r]);
      continue;
    }
    const oddScopes: unknown[] = [];
    for (let s = 0; s < scopes.length; s++) {
      const recs = leavesOf(scopes[s]);
      if (!recs) {
        oddScopes.push(scopes[s]);
        continue;
      }
      for (const rec of recs) leaves.push({ r, s, rec, bytes: jsonBytes(rec) });
    }
    if (oddScopes.length) odd.push({ ...(resources[r] as Obj), [shape.scope]: oddScopes });
  }

  const request = (top: unknown[]): Buffer => Buffer.from(JSON.stringify({ ...doc, [shape.top]: top }), "utf8");

  // One part from a run of leaves: each leaf under a copy of its own resource and scope.
  const build = (run: Leaf[]): Buffer => {
    const byRes = new Map<number, Map<number, unknown[]>>();
    for (const l of run) {
      let sm = byRes.get(l.r);
      if (!sm) byRes.set(l.r, (sm = new Map()));
      let arr = sm.get(l.s);
      if (!arr) sm.set(l.s, (arr = []));
      arr.push(l.rec);
    }
    const top: unknown[] = [];
    for (const [r, sm] of byRes) {
      const scopes = scopesOf(r)!;
      top.push({ ...(resources[r] as Obj), [shape.scope]: [...sm].map(([s, recs]) => ({ ...(scopes[s] as Obj), [shape.leaf]: recs })) });
    }
    return request(top);
  };

  // Container cost of a leaf joining a run: its resource and scope objects the first time each appears.
  const resCost = new Map<number, number>();
  const scopeCost = new Map<string, number>();
  const costOfRes = (r: number): number => {
    let c = resCost.get(r);
    if (c === undefined) {
      const { [shape.scope]: _drop, ...rest } = resources[r] as Obj;
      resCost.set(r, (c = jsonBytes(rest) + 32));
    }
    return c;
  };
  const costOfScope = (r: number, s: number): number => {
    const k = `${r}/${s}`;
    let c = scopeCost.get(k);
    if (c === undefined) {
      const { [shape.leaf]: _drop, ...rest } = scopesOf(r)![s] as Obj;
      scopeCost.set(k, (c = jsonBytes(rest) + 32));
    }
    return c;
  };

  const parts: Buffer[] = [];
  let rejected = 0;
  // The estimate decides where to cut; the exact length decides what's kept. A run that serializes too large is
  // halved until it fits, and a single leaf that can't fit alone is rejected.
  const emit = (run: Leaf[]): void => {
    if (!run.length) return;
    const buf = build(run);
    if (buf.length <= maxPartBytes) {
      parts.push(buf);
      return;
    }
    if (run.length === 1) {
      rejected += 1;
      return;
    }
    const mid = Math.ceil(run.length / 2);
    emit(run.slice(0, mid));
    emit(run.slice(mid));
  };

  const ENVELOPE = 64;
  let run: Leaf[] = [];
  let est = ENVELOPE;
  let seenRes = new Set<number>();
  let seenScope = new Set<string>();
  for (const l of leaves) {
    const k = `${l.r}/${l.s}`;
    const add = l.bytes + 1 + (seenRes.has(l.r) ? 0 : costOfRes(l.r)) + (seenScope.has(k) ? 0 : costOfScope(l.r, l.s));
    if (run.length && est + add > maxPartBytes) {
      emit(run);
      run = [];
      est = ENVELOPE;
      seenRes = new Set();
      seenScope = new Set();
    }
    run.push(l);
    est += l.bytes + 1 + (seenRes.has(l.r) ? 0 : costOfRes(l.r)) + (seenScope.has(k) ? 0 : costOfScope(l.r, l.s));
    seenRes.add(l.r);
    seenScope.add(k);
  }
  emit(run);

  if (odd.length) {
    const extra = request(odd);
    if (extra.length <= maxPartBytes) parts.push(extra);
    else rejected += 1;
  }
  return { parts, rejectedRecords: rejected, totalRecords: leaves.length };
}
