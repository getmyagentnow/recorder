// Shared retained-evidence classification for an assistant_response's correlation quality.
//
// This is the one place that distinguishes "request never observed" (incomplete — the retained
// history reaches the journal origin, so absence is proven) from "request removed by journal GC"
// (uncheckable — retained history starts past the origin, so absence cannot be checked). The batch
// normalizer (normalizeAll) has no retained-segment boundary and can only produce incomplete/
// ambiguous; both the live finality engine and the read-only doctor audit funnel through here so
// they classify a given response identically.

export type ResponseCorrelation = "auxiliary_joined" | "ambiguous" | "incomplete" | "uncheckable";

/**
 * @param hasRequestId      the response carries an explicit request_id
 * @param retainedCandidates count of retained api_request records for that (session, request_id)
 * @param boundary          lowest journal segment still retained (0 = origin retained / no truncation)
 */
export function classifyResponseCorrelation(
  hasRequestId: boolean,
  retainedCandidates: number,
  boundary: number
): ResponseCorrelation {
  if (!hasRequestId) return "incomplete"; // correlation is structurally impossible
  if (retainedCandidates === 1) return "auxiliary_joined";
  if (retainedCandidates > 1) return "ambiguous";
  // zero retained candidates: truncated history cannot be checked; a complete retained history
  // (boundary at origin) proves the request was genuinely never seen.
  return boundary > 0 ? "uncheckable" : "incomplete";
}
