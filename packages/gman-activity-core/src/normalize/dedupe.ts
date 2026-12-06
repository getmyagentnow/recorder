// Fingerprint/identity-based dedupe. Because event_id is derived
// from intrinsic sanitized keys, "same event_id" === "same logical event".
// No wall-clock buckets. Distinct legitimate events never collapse.
//
// Representative selection is order-independent: among duplicates we keep the
// one with the smallest (observed_at, capture_id, record_index) key, so
// shuffled input produces identical output.

import type { AgentActivityV1 } from "../schema/activity";

export interface DedupeResult {
  kept: AgentActivityV1[];
  collapsed: number;
}

function repKey(a: AgentActivityV1): string {
  const observed = a.observed_at ?? "￿";
  const cap = a.raw_ref?.capture_id ?? "￿";
  const idx = String(a.raw_ref?.record_index ?? Number.MAX_SAFE_INTEGER).padStart(12, "0");
  return `${observed}␟${cap}␟${idx}`;
}

export function dedupeByEventId(activities: AgentActivityV1[]): DedupeResult {
  const groups = new Map<string, AgentActivityV1[]>();
  for (const a of activities) {
    const g = groups.get(a.event_id);
    if (g) g.push(a);
    else groups.set(a.event_id, [a]);
  }
  const kept: AgentActivityV1[] = [];
  let collapsed = 0;
  for (const group of groups.values()) {
    group.sort((x, y) => (repKey(x) < repKey(y) ? -1 : 1));
    const rep = group[0];
    const dropped = group.length - 1;
    collapsed += dropped;
    if (rep.session && dropped > 0) {
      rep.session.duplicates_collapsed += dropped;
    }
    kept.push(rep);
  }
  return { kept, collapsed };
}
