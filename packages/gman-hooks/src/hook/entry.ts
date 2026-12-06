// Hook binary logic. Contract: bounded stdin read to EOF, retain only
// the configured prefix (+ original byte count + truncation marker), one framed
// append, exit 0, no stdout, no network. Never close the pipe early while
// Claude is still writing.

import { Readable } from "stream";
import { appendRecordSafe } from "../journal/writer";
import type { CaptureSourceKind } from "../types";

export interface HookRunResult {
  capture_id: string;
  original_bytes: number;
  truncated: boolean;
}

/**
 * Drain `stdin` fully (to EOF) with bounded memory: keep only the first
 * `prefixBytes`, but keep counting all bytes so `original_bytes` is exact and
 * the source keeps writing until it chooses to close. This avoids A2's failure
 * mode of exiting at the cap and tearing the pipe.
 */
export async function drainBounded(
  stdin: Readable,
  prefixBytes: number
): Promise<{ prefix: Buffer; originalBytes: number; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let kept = 0;
  let total = 0;
  for await (const chunk of stdin) {
    const c = chunk as Buffer;
    total += c.length;
    if (kept < prefixBytes) {
      const take = Math.min(prefixBytes - kept, c.length);
      chunks.push(c.subarray(0, take));
      kept += take;
    }
    // else: keep reading to EOF but drop bytes past the prefix (bounded memory).
  }
  return {
    prefix: Buffer.concat(chunks, kept),
    originalBytes: total,
    truncated: total > prefixBytes,
  };
}

export interface HookDeps {
  journalPath: string;
  nodeNs: string;
  prefixBytes: number;
  now: () => number;
}

/**
 * Full hook run. Returns a result for tests; the CLI wrapper ignores it,
 * prints nothing, and exits 0 regardless (errors are swallowed so a telemetry
 * fault can never fail the agent's tool call).
 */
export async function runHook(
  kind: CaptureSourceKind,
  stdin: Readable,
  deps: HookDeps
): Promise<HookRunResult> {
  const { prefix, originalBytes, truncated } = await drainBounded(stdin, deps.prefixBytes);
  // Serialized, fail-open append (journal dir lock) — safe under many concurrent
  // hook processes; a lock failure drops the record but never fails the agent.
  const res = await appendRecordSafe(deps.journalPath, deps.nodeNs, kind, prefix, {
    originalBytes,
    truncated,
    atMs: deps.now(),
  });
  return { capture_id: res.capture_id, original_bytes: originalBytes, truncated };
}
