// Deterministic correlation/finality engine.
//
// Responsibilities:
//  - accumulate journal-derived SourceRecords, keyed only by explicit
//    intrinsic identifiers (never arrival order);
//  - wait a measured settlement window for the complementary source after
//    terminal evidence appears;
//  - emit exactly one finalized canonical activity per logical event, via the
//    normalizer (which does the real join/dedup);
//  - finalize unmatched records as explicit partial/orphan after a hard timeout
//    or session-close grace;
//  - retain-and-count late data; never emit a second version of an event_id.
//
// State is reconstructable from the append-only journal + the persisted
// emitted-event_id set: re-adding all journal records is idempotent by
// intrinsic record identity (kind:capture_id:record_index), and re-finalizing
// yields the same deterministic event_id which the emitted set suppresses.

import { ingestCapture, normalizeAll, classifyObservedEvent, isIntentionalZeroOutput, recordIdentity, riskFlags, toolCorrelationId, type RepoRef, type RiskFlag } from "@gman-ai/activity-core";
import { classifyResponseCorrelation } from "./response-correlation";
import type { RepoPaths } from "./repo-info";
import type { CaptureSourceKind, DeliveryItem, JournalRecord } from "../types";

interface Tagged {
  rec: any; // SourceRecord
  offset: number; // journal frame offset — for ordering + source_offsets (not a unique key)
  recordIndex: number; // position of this source record within its frame (tie-break within an offset)
  atMs: number;
  session: string;
  terminal: boolean;
  segment: number;
}

interface Bucket {
  key: string;
  session: string;
  // Keyed by intrinsic source-record identity (kind:capture_id:record_index), not jr.offset: one
  // journal frame can carry several OTLP records, so multiple records share an offset. Offset alone
  // would collapse them (dropping e.g. a terminal tool_result that shares a frame with tool_decision).
  records: Map<string, Tagged>;
  firstSeenMs: number;
  terminalSeenMs?: number;
  minSegment: number; // lowest journal segment this bucket depends on
  /** Set when a SessionEnd at/after this bucket's start closed its episode. */
  closedByMs?: number;
  finalized: boolean;
}

/** Auxiliary long-subagent lifecycle (canonical start/stop stay separate). */
interface SubagentState {
  session: string;
  startMs: number;
  startSegment: number; // Pins the journal segment until the subagent ends
  stopped: boolean;
  abandoned: boolean;
}

/**
 * Default settlement window. Claude Code batches OTel logs (5 s by default; init sets 1 s),
 * so a tool's otel half can land several seconds after its PostToolUse hook. The window must
 * exceed the export interval with margin, or the otel half arrives after finalization and is
 * lost. 3 s lost about a third of tool calls' otel evidence in a real 2.1.337 session.
 */
export const DEFAULT_SETTLEMENT_MS = 8000;

export interface FinalityConfig {
  /** After terminal evidence, wait this long for the complementary source. */
  settlementMs: number;
  /**
   * How long an opened (non-terminal) tool/subagent may run before it is
   * treated as abandoned. Measured in hours/days, not seconds — a real 2-hour
   * build or an approval wait must stay open. Default set by callers (48h).
   */
  abandonmentMs: number;
  /**
   * The git repository a session started in, from its SessionStart cwd. Called once per
   * SessionStart record, when the daemon first ingests it; the result is attached to the
   * session.start activity as session.repo.
   */
  repoFor?: (cwd: string) => RepoRef | undefined;
  /** The git work tree containing a tool call's cwd, for the "outside the repo" flag. */
  repoPathsFor?: (cwd: string) => RepoPaths | undefined;
  /** The user's home directory, to resolve `~` in commands. */
  home?: string;
  /** Clock for repoFor's freshness check. Default Date.now. */
  now?: () => number;
}

/**
 * Repository facts read later than this after the SessionStart hook ran may describe a
 * later checkout, so the branch is left out (the repository id is kept).
 */
export const REPO_BRANCH_FRESH_MS = 2 * 60 * 1000;

export interface FinalityMetrics {
  finalized: number;
  lateRecords: number;
  orphaned: number;
  abandoned: number;
  openBuckets: number;
  /** Open buckets that have an explicit start but no terminal yet (running). */
  running: number;
  /** Subagents started but not yet stopped. */
  subagentsRunning: number;
  /** Subagents that ran past the abandonment window without stopping. */
  subagentsAbandoned: number;
  /**
   * Late-response correlation, re-derived at report time from the current retained api_request
   * evidence + boundary (so live-after-GC and a fresh restart agree). Counts assistant_response
   * records seen in the retained window by their disposition/quality — accounting only, never a
   * mutated activity or a persisted field.
   */
  responseCorrelation: {
    auxiliary_joined: number; // exactly one retained api_request candidate
    ambiguous: number; //        multiple retained candidates
    incomplete: number; //       zero candidates, history complete (boundary at origin) or id-less
    uncheckable: number; //      zero candidates, earlier history truncated (boundary > origin)
  };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export type BucketDurability = "resolved" | "open" | "zero_output";

/**
 * Pure decision seam: classify one open bucket from the event_ids it would produce and the
 * durable set (terminal ∪ pending). A bucket is resolved only when it produced ≥1 activity and
 * Every produced id is durable — a bucket producing multiple ids of which only a subset is
 * durable stays `open`. A bucket that produced no ids is `zero_output` (never resolved-by-empty).
 * No I/O, no state — trivially unit-testable with multiple ids.
 */
export function classifyBucketDurability(producedIds: readonly string[], durable: ReadonlySet<string>): BucketDurability {
  if (producedIds.length === 0) return "zero_output";
  return producedIds.every((id) => durable.has(id)) ? "resolved" : "open";
}

function sourceKind(kind: CaptureSourceKind): "hook-json" | "otlp-logs" | "otlp-traces" {
  return kind === "hook" ? "hook-json" : kind;
}

/** Explicit-identifier finality key + terminal flag for one SourceRecord. */
function classify(rec: any): { key: string; session: string; terminal: boolean } | null {
  if (rec.kind === "hook") {
    const session = str(rec.payload?.session_id) ?? "unknown";
    const ev = str(rec.payload?.hook_event_name);
    const tid = toolCorrelationId(rec); // shared tool-correlation-id helper (no drift)
    if ((ev === "PreToolUse" || ev === "PostToolUse" || ev === "PostToolUseFailure") && tid) {
      return { key: `tool:${session}:${tid}`, session, terminal: ev !== "PreToolUse" };
    }
    if (ev === "SubagentStart" || ev === "SubagentStop") {
      const aid = str(rec.payload?.agent_id) ?? "unknown";
      const phase = ev === "SubagentStart" ? "start" : "stop";
      return { key: `sub:${session}:${aid}:${phase}`, session, terminal: true };
    }
    if (ev === "SessionStart") {
      return { key: `sess:${session}:start`, session, terminal: true };
    }
    // Unsupported hook events still become their own settle-fast bucket.
    return { key: `hookmisc:${session}:${rec.capture_id}:${rec.record_index}`, session, terminal: true };
  }
  if (rec.kind === "otel-log") {
    const session = str(rec.attrs?.["session.id"]) ?? "unknown";
    const name = str(rec.attrs?.["event.name"]);
    const tid = toolCorrelationId(rec); // shared tool-correlation-id helper (no drift)
    if ((name === "tool_decision" || name === "tool_result") && tid) {
      const reject = name === "tool_decision" && str(rec.attrs?.["decision"]) === "reject";
      return { key: `tool:${session}:${tid}`, session, terminal: name === "tool_result" || reject };
    }
    if (name === "user_prompt") {
      return { key: `prompt:${session}:${str(rec.attrs?.["prompt.id"]) ?? rec.record_index}`, session, terminal: true };
    }
    if (name === "api_request") {
      return { key: `llm:${session}:${str(rec.attrs?.["request_id"]) ?? rec.record_index}`, session, terminal: true };
    }
    if (name === "assistant_response") {
      // With a valid request_id, join the same llm bucket as its api_request, as a
      // Non-terminal record (api_request stays the terminal) so at finalization the normalizer
      // consumes it as auxiliary_joined. Missing request_id must not collapse into a shared llm
      // bucket — it gets its own settle-fast bucket (normalizes to the visible unsupported envelope).
      const rid = str(rec.attrs?.["request_id"]);
      if (rid) return { key: `llm:${session}:${rid}`, session, terminal: false };
      return { key: `resp:${session}:${rec.capture_id}:${rec.record_index}`, session, terminal: true };
    }
    if (name === "subagent_completed") {
      return { key: `subsum:${session}:${rec.capture_id}:${rec.record_index}`, session, terminal: true };
    }
    return { key: `otelmisc:${session}:${rec.capture_id}:${rec.record_index}`, session, terminal: true };
  }
  if (rec.kind === "otel-span") {
    const session = str(rec.attrs?.["session.id"]) ?? "unknown";
    const tid = toolCorrelationId(rec); // shared: tool_use_id ?? gen_ai.tool.call.id
    if (tid) return { key: `tool:${session}:${tid}`, session, terminal: false };
    // spans without an explicit tool id belong to no activity
    return null;
  }
  return null;
}

export class FinalityEngine {
  private buckets = new Map<string, Bucket>();
  private emitted: Set<string>;
  // lateRecords is a per-life live-observation counter: a record that arrived for a bucket this
  // process had already finalized. It is deliberately not restart-invariant — the journal records no
  // finalization timing, so on rebuild the request and its late record replay together into one fresh
  // unfinalized bucket and nothing is observed "late". The restart-stable correlation fact lives in
  // `responses`/`apiEvidence` → responseCorrelation (re-derived, GC/restart-consistent). Keyed by
  // Intrinsic identity (single per multi-srcRecord, replay-idempotent within a life); value = segment,
  // evicted below the boundary only to bound memory over a long life (not to mirror a restart).
  private lateSeen = new Map<string, number>();
  /** Lowest journal segment still retained on disk (propagated from GC). Below it, evidence is gone. */
  private lowestRetainedSegment = 0;
  // Semantic late-response classification. Both are segment-tagged and retained-window scoped
  // (evicted with the boundary), and the correlation is re-derived at report time from the current
  // retained state — so live-after-GC and a fresh restart classify the same response identically.
  //   apiEvidence: "session|request_id" -> (intrinsic api_request identity -> journal segment)
  //   responses:   intrinsic assistant_response identity -> { key: "session|request_id"|null, segment }
  private apiEvidence = new Map<string, Map<string, number>>();
  private responses = new Map<string, { key: string | null; segment: number }>();
  private orphaned = 0;
  private abandonedCount = 0;
  private subagents = new Map<string, SubagentState>(); // keyed session:agent_id
  /** Per-session episode counter (bumped on resume/clear/compact/fork). */
  private episodes = new Map<string, number>();
  /** Provider session ids that produced at least one hook record (hooks exist only in enrolled projects). */
  private hookSessions = new Set<string>();
  /** session.repo per SessionStart journal frame (capture_id), read at first ingest; null = none. */
  private repoByStart = new Map<string, RepoRef | null>();

  constructor(
    private readonly cfg: FinalityConfig,
    emittedSeed: Iterable<string> = []
  ) {
    this.emitted = new Set(emittedSeed);
  }

  /** Ingest one journal record. Idempotent by intrinsic record identity. */
  addJournalRecord(jr: JournalRecord): void {
    // Control signals handled before ingest.
    if (jr.header.kind === "hook") {
      try {
        const p = JSON.parse(jr.payload.toString("utf8"));
        const inner = p && typeof p.input === "object" ? p.input : p;
        const ev = inner?.hook_event_name;
        const session = typeof inner?.session_id === "string" ? inner.session_id : undefined;
        if (session) this.hookSessions.add(session);
        if (ev === "SessionEnd" && session) {
          // Episode-scoped close — only buckets that started at/before this
          // SessionEnd close. A later resume tool (started after) stays open.
          // Claude Code flushes its last OTel batch on exit, after the SessionEnd hook, so the
          // episode becomes closeable one settlement window later, not at the hook itself.
          this.markSessionClosed(session, jr.header.at_ms, jr.header.at_ms + this.cfg.settlementMs);
          return;
        }
        if (ev === "SessionStart" && session) {
          const src = inner?.source;
          // A resume/clear/compact/fork starts a new episode — do not reopen
          // earlier buckets (they were closed by timestamp), just bump the run.
          if (src === "resume" || src === "clear" || src === "compact" || src === "fork") {
            this.episodes.set(session, (this.episodes.get(session) ?? 0) + 1);
          } else if (!this.episodes.has(session)) {
            this.episodes.set(session, 0);
          }
          if (this.cfg.repoFor && !this.repoByStart.has(jr.header.capture_id)) {
            this.repoByStart.set(jr.header.capture_id, this.readRepo(inner?.cwd, jr.header.at_ms));
          }
          // fall through: SessionStart still becomes a session.start activity
        }
        // Track long-subagent lifecycle (separate from canonical
        // activities), scoped to the session episode + agent_id so a resumed
        // episode reusing an agent id is distinct.
        if ((ev === "SubagentStart" || ev === "SubagentStop") && session) {
          const agentId = typeof inner?.agent_id === "string" ? inner.agent_id : "unknown";
          const episode = this.episodes.get(session) ?? 0;
          const k = `${session}:${episode}:${agentId}`;
          if (ev === "SubagentStart") {
            if (!this.subagents.has(k)) this.subagents.set(k, { session, startMs: jr.header.at_ms, startSegment: jr.segment, stopped: false, abandoned: false });
          } else {
            const s = this.subagents.get(k);
            if (s) s.stopped = true;
            else this.subagents.set(k, { session, startMs: jr.header.at_ms, startSegment: jr.segment, stopped: true, abandoned: false });
          }
          // fall through: emit the canonical subagent.lifecycle activity too
        }
      } catch {
        /* fall through to normal ingest */
      }
    }
    let srcRecords: any[];
    try {
      srcRecords = ingestCapture(jr.payload, {
        capture_id: jr.header.capture_id,
        source_kind: sourceKind(jr.header.kind),
        // RC-B: the journal frame's receive time is the truthful "observed_at" (when GMAN observed the
        // record). Threading it lets hook-derived activities (hook-only tool.call, session/subagent
        // lifecycle) anchor by observed time instead of falling to the unanchored tail. It never sets
        // occurred_at (that derives solely from OTel time_unix_nano), so no occurrence time is invented
        // and hook-only rows stay degraded/orphan.
        observed_at_ms: jr.header.at_ms,
      });
    } catch {
      return; // hostile payload; ingest never throws on data, but be safe
    }
    for (const rec of srcRecords) {
      if (rec.kind === "quarantine") continue;
      const c = classify(rec);
      if (!c) continue;
      // Semantic correlation evidence, tracked for every llm request/response (late or not) so the
      // classification is identical whether the response arrives live-late or is replayed on restart.
      // Both indexes are keyed by intrinsic identity + tagged with the journal segment; the outcome is
      // re-derived at report time from whatever is still retained (see metrics()).
      if (rec.kind === "otel-log") {
        const fam = classifyObservedEvent(rec).family;
        if (fam === "llm_request") {
          const rid = str(rec.attrs?.["request_id"]);
          if (rid) {
            const k = `${c.session}|${rid}`;
            let ev = this.apiEvidence.get(k);
            if (!ev) this.apiEvidence.set(k, (ev = new Map()));
            ev.set(recordIdentity(rec), jr.segment); // idempotent: same identity → same entry
          }
        } else if (fam === "llm_response") {
          const id = recordIdentity(rec);
          if (!this.responses.has(id)) {
            const rid = str(rec.attrs?.["request_id"]);
            this.responses.set(id, { key: rid ? `${c.session}|${rid}` : null, segment: jr.segment });
          }
        }
      }
      let bucket = this.buckets.get(c.key);
      if (!bucket) {
        bucket = { key: c.key, session: c.session, records: new Map(), firstSeenMs: jr.header.at_ms, minSegment: jr.segment, finalized: false };
        this.buckets.set(c.key, bucket);
      }
      if (bucket.finalized) {
        // Live-only lateness: Genuinely-new evidence that arrived after we finalized this bucket in
        // This process. A record already in the finalized bucket (an exact replay of the same frame)
        // is not late — only a previously-unseen identity counts, once. On restart this branch does
        // not run (the bucket replays unfinalized) — by design; see the `lateSeen` field note.
        const id = recordIdentity(rec);
        if (!bucket.records.has(id) && !this.lateSeen.has(id)) this.lateSeen.set(id, jr.segment);
        continue;
      }
      const identity = recordIdentity(rec); // stable across replay and unique per source record in a frame
      if (bucket.records.has(identity)) continue; // replay idempotency (same frame → same identities)
      bucket.records.set(identity, { rec, offset: jr.offset, recordIndex: rec.record_index, atMs: jr.header.at_ms, session: c.session, terminal: c.terminal, segment: jr.segment });
      bucket.firstSeenMs = Math.min(bucket.firstSeenMs, jr.header.at_ms);
      bucket.minSegment = Math.min(bucket.minSegment, jr.segment);
      if (c.terminal) {
        bucket.terminalSeenMs = bucket.terminalSeenMs === undefined ? jr.header.at_ms : Math.min(bucket.terminalSeenMs, jr.header.at_ms);
      }
    }
  }

  /**
   * Close the episode ending at `atMs` — mark every open bucket of this
   * session that started at/before `atMs` as closable. Buckets started after
   * (a resumed episode) are untouched. `atMs = Infinity` closes all (used by an
   * explicit "close now" caller). Replay-safe: an unfinished earlier-episode
   * bucket finalizes; a later resume bucket never reopens.
   */
  markSessionClosed(session: string, closeAtMs?: number, closeableAtMs?: number): void {
    // Selection: only buckets that started at/before the close (closeAtMs). An
    // explicit close with no time (closeAtMs undefined) closes all open buckets.
    const threshold = closeAtMs ?? Infinity;
    // closedByMs is the when-closeable time: closeableAtMs when given (SessionEnd plus
    // the settlement grace), else the close time, or 0 ("closeable immediately") for an
    // explicit close-now call.
    const closeableAt = closeableAtMs ?? closeAtMs ?? 0;
    for (const b of this.buckets.values()) {
      if (b.finalized || b.session !== session) continue;
      if (b.firstSeenMs <= threshold && b.closedByMs === undefined) b.closedByMs = closeableAt;
    }
    // A SessionEnd terminalizes its episode's still-running subagents rather
    // than leaving them "running" for another 48h.
    for (const s of this.subagents.values()) {
      if (s.session === session && !s.stopped && s.startMs <= threshold) s.stopped = true;
    }
  }

  /**
   * Advance the clock; return newly-finalized delivery items.
   *
   * Lifecycle: an open bucket finalizes only when
   *   (a) terminal evidence arrived and the settlement window elapsed, or
   *   (b) its session was explicitly closed (SessionEnd), or
   *   (c) it has been open past the abandonment limit (hours/days).
   * A non-terminal bucket is never finalized merely because a short timeout
   * passed — a 2-hour tool stays open and finalizes correctly when its real
   * terminal record finally arrives.
   */
  tick(nowMs: number): DeliveryItem[] {
    const out: DeliveryItem[] = [];
    this.sweepSubagents(nowMs);
    for (const key of [...this.buckets.keys()].sort()) {
      const b = this.buckets.get(key)!;
      if (b.finalized) continue;
      const settleReady = b.terminalSeenMs !== undefined && nowMs - b.terminalSeenMs >= this.cfg.settlementMs;
      const sessionClosed = b.closedByMs !== undefined && nowMs >= b.closedByMs;
      const abandoned = b.terminalSeenMs === undefined && nowMs - b.firstSeenMs >= this.cfg.abandonmentMs;
      if (!(settleReady || sessionClosed || abandoned)) continue;
      const isOrphan = b.terminalSeenMs === undefined;
      const items = this.finalize(b);
      out.push(...items);
      if (isOrphan) {
        this.orphaned += 1;
        if (abandoned) this.abandonedCount += 1;
      }
    }
    return out;
  }

  /**
   * Lowest journal segment any still-open bucket depends on. Journal GC
   * must not retire segments at or above this — a 2-hour tool's PreToolUse must
   * survive in the journal until it completes.
   */
  minOpenSegment(): number {
    let min = Infinity;
    for (const b of this.buckets.values()) if (!b.finalized) min = Math.min(min, b.minSegment);
    // A running (not stopped, not abandoned) subagent pins its start
    // segment so journal GC can't forget it before it ends or is abandoned.
    for (const s of this.subagents.values()) if (!s.stopped && !s.abandoned) min = Math.min(min, s.startSegment);
    return min;
  }

  private finalize(b: Bucket): DeliveryItem[] {
    b.finalized = true;
    // Deterministic order: by frame offset, then by in-frame record index (ties within one frame).
    const tagged = [...b.records.values()].sort((a, c) => a.offset - c.offset || a.recordIndex - c.recordIndex);
    const records = tagged.map((t) => t.rec);
    // source_offsets = distinct journal frame offsets (a frame with N records contributes one offset).
    const offsets = [...new Set(tagged.map((t) => t.offset))].sort((a, c) => a - c);
    const maxSegment = Math.max(...tagged.map((t) => t.segment), b.minSegment);
    const out: DeliveryItem[] = [];
    let batch;
    try {
      batch = normalizeAll(records);
    } catch {
      batch = undefined;
    }
    for (const session of batch?.sessions ?? []) {
      for (const activity of session.activities) {
        const eid = (activity as any).event_id as string;
        if (this.emitted.has(eid)) continue;
        this.emitted.add(eid);
        if (activity.activity_type === "session.start" && activity.session) {
          const repo = this.repoForSession(records, session.source.source_session_id);
          if (repo) activity.session.repo = repo;
        }
        const flags = activity.activity_type === "tool.call" ? this.flagsFor(records, activity.correlation.tool_use_id) : [];
        out.push({
          event_id: eid,
          session_id: session.source.source_session_id,
          activity,
          ...(flags.length > 0 ? { flags } : {}),
          source_offsets: offsets,
          max_segment: maxSegment,
        });
      }
    }
    for (const r of records) if (r.kind === "hook" && r.event_name === "SessionStart") this.repoByStart.delete(r.capture_id);
    return out;
  }

  /** Repository facts for a SessionStart's cwd, as of now; no branch when now is too long after the hook ran. */
  private readRepo(cwd: unknown, hookAtMs: number): RepoRef | null {
    if (typeof cwd !== "string" || cwd.length === 0) return null;
    try {
      const repo = this.cfg.repoFor!(cwd);
      if (!repo) return null;
      if ((this.cfg.now ?? Date.now)() - hookAtMs <= REPO_BRANCH_FRESH_MS) return repo;
      const { branch: _branch, branch_id: _branchId, ...rest } = repo;
      return rest;
    } catch {
      return null; // repository facts are optional
    }
  }

  /** session.repo read when the session's first SessionStart in this bucket was ingested. */
  private repoForSession(records: any[], session: string): RepoRef | undefined {
    for (const r of records) {
      if (r.kind !== "hook" || r.event_name !== "SessionStart" || r.payload?.session_id !== session) continue;
      const repo = this.repoByStart.get(r.capture_id);
      if (repo) return repo;
    }
    return undefined;
  }

  /** Risk flags for a tool call, from the first hook record that carries its input (the pre hook when there is one). */
  private flagsFor(records: any[], toolUseId: string | undefined): RiskFlag[] {
    const own = records.filter((r) => r.kind === "hook" && toolUseId !== undefined && r.payload?.tool_use_id === toolUseId && r.payload?.tool_input);
    const rec = own.find((r) => r.event_name === "PreToolUse") ?? own[0];
    if (!rec) return [];
    const cwd = typeof rec.payload.cwd === "string" && rec.payload.cwd.length > 0 ? (rec.payload.cwd as string) : undefined;
    let repo: RepoPaths | undefined;
    try {
      repo = cwd ? this.cfg.repoPathsFor?.(cwd) : undefined;
    } catch {
      /* the repo is optional */
    }
    return riskFlags(rec.payload.tool_name, rec.payload.tool_input, { cwd, ...repo, home: this.cfg.home });
  }

  /** True iff a hook record for this provider session has been journaled. */
  hasHookEvidence(session: string): boolean {
    return this.hookSessions.has(session);
  }

  emittedIds(): string[] {
    return [...this.emitted].sort();
  }

  /**
   * Set the retained-journal boundary (lowest segment still on disk, from GC or a rebuild
   * scan). Drops evidence below it so the restart-stable response correlation is re-derived only
   * from retained records; also forgets late identities below it to bound memory (lateRecords is a
   * per-life signal, so this eviction is housekeeping, not a restart-equivalence guarantee).
   */
  setRetainedSegmentBoundary(segment: number): void {
    this.lowestRetainedSegment = segment;
    for (const [id, seg] of this.lateSeen) if (seg < segment) this.lateSeen.delete(id);
    for (const [id, r] of this.responses) if (r.segment < segment) this.responses.delete(id);
    for (const [k, ev] of this.apiEvidence) {
      for (const [id, seg] of ev) if (seg < segment) ev.delete(id);
      if (ev.size === 0) this.apiEvidence.delete(k);
    }
  }

  /**
   * Classify one retained assistant_response from the current retained api_request evidence and
   * boundary. Re-derived (not cached) so a candidate that has since been GC'd flips a formerly-matched
   * response to `uncheckable` — making live-after-GC and a fresh restart produce the same answer.
   */
  private classifyResponse(r: { key: string | null; segment: number }): keyof FinalityMetrics["responseCorrelation"] {
    let candidates = 0;
    if (r.key !== null) {
      const ev = this.apiEvidence.get(r.key);
      if (ev) for (const seg of ev.values()) if (seg >= this.lowestRetainedSegment) candidates += 1;
    }
    return classifyResponseCorrelation(r.key !== null, candidates, this.lowestRetainedSegment);
  }

  /** Current retained-journal boundary (for status/tests). */
  retainedSegmentBoundary(): number {
    return this.lowestRetainedSegment;
  }

  /**
   * Read-only reconciliation for status. After a pure rebuild every bucket is
   * `finalized:false` (rebuild never ticks), so a naive openBuckets count reports
   * already-delivered work as still-open (a drained session once reported `open 78`). This recomputes
   * the genuinely-open count by treating a bucket as resolved iff it produces ≥1
   * activity and every produced event_id is already durable (terminal ∪ pending, passed
   * in as `durable`).
   *
   * Pure: mutates no bucket, counter, subagent, or the emitted set — it only reads.
   * Edge rules:
   *  - a zero-output bucket (normalizes to no activities) is not resolved-by-empty; it
   *    stays open and is also counted in `zeroOutput` so it is reported honestly;
   *  - a partially-durable multi-activity bucket stays open;
   *  - past `cap` buckets the scan stops normalizing and the result is `approximate`
   *    (those remaining buckets are counted as open without inspection).
   */
  reconcileOpen(durable: ReadonlySet<string>, cap = 5000): {
    open: number;
    running: number;
    zeroOutput: number;
    approximate: boolean;
  } {
    let open = 0, running = 0, zeroOutput = 0, approximate = false, processed = 0;
    for (const b of this.buckets.values()) {
      if (b.finalized) continue; // already resolved in-engine
      const isRunning = b.terminalSeenMs === undefined;
      if (processed >= cap) { approximate = true; open += 1; if (isRunning) running += 1; continue; }
      processed += 1;
      const records = [...b.records.values()].sort((a, c) => a.offset - c.offset || a.recordIndex - c.recordIndex).map((t) => t.rec);
      let ids: string[] = [];
      try {
        const batch = normalizeAll(records); // pure normalizer; no engine state touched
        ids = batch.sessions.flatMap((s) => s.activities.map((a) => (a as any).event_id as string));
      } catch {
        ids = [];
      }
      const cls = classifyBucketDurability(ids, durable);
      if (cls === "resolved") continue;      // ≥1 activity AND all durable
      if (cls === "zero_output") {
        // A bucket that produces no activity is suppressed only when it is
        // positively an intentional-zero-output family (hook meta / mcp connection).
        // A genuinely-unexplained zero-output bucket stays visible (open + zeroOutput).
        if (records.length > 0 && records.every((rec) => isIntentionalZeroOutput(classifyObservedEvent(rec).family))) {
          continue; // intentional (meta/operational) — no open/zero-output alarm
        }
        zeroOutput += 1; // Not finalized-by-empty; unexplained zero-output stays loud
      }
      open += 1;                             // "open" (incl. partial subset) and zero_output both count open
      if (isRunning) running += 1;
    }
    return { open, running, zeroOutput, approximate };
  }

  /** Mark subagents that ran past the abandonment window (call from tick). */
  private sweepSubagents(nowMs: number): void {
    for (const s of this.subagents.values()) {
      if (!s.stopped && !s.abandoned && nowMs - s.startMs >= this.cfg.abandonmentMs) s.abandoned = true;
    }
  }

  /** Current episode/run index for a session (logical→run→activity for UI). */
  episodeOf(session: string): number {
    return this.episodes.get(session) ?? 0;
  }

  metrics(): FinalityMetrics {
    let open = 0;
    let running = 0;
    for (const b of this.buckets.values()) {
      if (b.finalized) continue;
      open += 1;
      if (b.terminalSeenMs === undefined) running += 1; // opened, awaiting terminal
    }
    let subRunning = 0, subAbandoned = 0;
    for (const s of this.subagents.values()) {
      if (s.abandoned) subAbandoned += 1;
      else if (!s.stopped) subRunning += 1;
    }
    // Re-derive response correlation from the current retained state (not cached at ingest),
    // so a GC that removes a request flips its response to uncheckable identically live and on restart.
    const responseCorrelation = { auxiliary_joined: 0, ambiguous: 0, incomplete: 0, uncheckable: 0 };
    for (const r of this.responses.values()) {
      if (r.segment < this.lowestRetainedSegment) continue; // outside the retained window
      responseCorrelation[this.classifyResponse(r)] += 1;
    }
    return {
      finalized: this.emitted.size,
      lateRecords: this.lateSeen.size,
      orphaned: this.orphaned,
      abandoned: this.abandonedCount,
      openBuckets: open,
      running,
      subagentsRunning: subRunning,
      subagentsAbandoned: subAbandoned,
      responseCorrelation,
    };
  }
}
