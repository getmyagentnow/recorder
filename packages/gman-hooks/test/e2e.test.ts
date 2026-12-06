// End-to-end through the real Orchestrator: journal (written via the hook
// entry) → capture poll → raw mirror → finality → durable outbox → delivery
// worker → fake ingest. Plus a durable-outbox outage-recovery test.

import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Orchestrator, resolvePaths, runHook, nodeNamespace, DEFAULT_LIMITS, appendRecord } from "../src";
import { FakeIngest } from "./fake-ingest";

let root: string;
beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-e2e-"))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const CLAUDE_SESSION = "521ea96f-f8f1-4ed0-9967-bb781846871a";
function streamOf(buf: Buffer): Readable {
  return Readable.from([buf]);
}

/** Write hook records through the real hook entry (not manual journal writes). */
async function writeHook(paths: ReturnType<typeof resolvePaths>, ns: string, obj: unknown) {
  await runHook("hook", streamOf(Buffer.from(JSON.stringify(obj))), { journalPath: paths.journal, nodeNs: ns, prefixBytes: DEFAULT_LIMITS.hookPrefixBytes, now: () => Date.now() });
}
/** Write an OTLP body via the same journal append the receiver uses. */
function writeOtel(paths: ReturnType<typeof resolvePaths>, ns: string, eventName: string, attrs: Record<string, unknown>) {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": CLAUDE_SESSION, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
  appendRecord(paths.journal, ns, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs: Date.now() });
}

async function seedSession(paths: ReturnType<typeof resolvePaths>, ns: string) {
  await writeHook(paths, ns, { session_id: CLAUDE_SESSION, hook_event_name: "SessionStart", source: "startup", cwd: "/w" });
  writeOtel(paths, ns, "api_request", { model: "claude", request_id: "req1", input_tokens: "10", cost_usd: "0.001" });
  await writeHook(paths, ns, { session_id: CLAUDE_SESSION, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/w/a.txt" }, cwd: "/w" });
  writeOtel(paths, ns, "tool_decision", { tool_name: "Read", tool_use_id: "t1", decision: "accept", source: "config" });
  writeOtel(paths, ns, "tool_result", { tool_name: "Read", tool_use_id: "t1", success: "true", duration_ms: "3" });
  await writeHook(paths, ns, { session_id: CLAUDE_SESSION, hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/w/a.txt" }, duration_ms: 3, cwd: "/w" });
  await writeHook(paths, ns, { session_id: CLAUDE_SESSION, hook_event_name: "SessionEnd", reason: "clear" });
}

describe("end-to-end via the Orchestrator", () => {
  it("delivers finalized metadata-only activities under one v4 session UUID, raw mirrored locally", async () => {
    const paths = resolvePaths(root);
    const ns = nodeNamespace("seed-abc");
    await seedSession(paths, ns);

    const fake = new FakeIngest();
    const orch = new Orchestrator({ paths, target: { baseUrl: "http://127.0.0.1:9999" }, fetcher: fake.fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });
    await orch.drainAll();

    const kinds = fake.posts.map((p) => p.activity.activity_type).sort();
    expect(kinds).toContain("tool.call");
    expect(kinds).toContain("llm.request");
    expect(kinds).toContain("session.start");

    // one v4 session UUID for every post
    const sids = new Set(fake.posts.map((p) => p.session_id));
    expect(sids.size).toBe(1);
    expect([...sids][0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab]/);

    // metadata-only: no absolute paths, no content
    const text = JSON.stringify(fake.posts);
    expect(text).not.toContain("/w/");
    const tool = fake.posts.find((p) => p.activity.activity_type === "tool.call")!;
    expect(tool.activity.tool.target).toBe("a.txt");
    expect(tool.activity.provenance.otel && tool.activity.provenance.hook).toBe(true);
    expect(tool.activity.content_scope).toBe("metadata_only");

    // raw store was actually populated: raw_ref resolves to bytes on host
    const rawDirs = fs.readdirSync(paths.rawStore);
    expect(rawDirs.length).toBeGreaterThan(0);
  });

  it("outage recovery via durable outbox: worker offline, then drains with no loss/dup", async () => {
    const paths = resolvePaths(root);
    const ns = nodeNamespace("seed-xyz");
    await seedSession(paths, ns);

    // Gateway down: everything settles into the durable outbox but nothing delivers.
    const down = new FakeIngest({ scriptNetworkError: () => true });
    const orch1 = new Orchestrator({ paths, target: { baseUrl: "http://127.0.0.1:9999" }, fetcher: down.fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });
    await orch1.drainAll();
    expect(down.posts).toHaveLength(0);
    const pendingAfterOutage = orch1.capture.outbox.counts().pending;
    expect(pendingAfterOutage).toBeGreaterThan(0);

    // Fresh process (new Orchestrator) reads the durable outbox and delivers.
    const up = new FakeIngest({ idempotent: true });
    const orch2 = new Orchestrator({ paths, target: { baseUrl: "http://127.0.0.1:9999" }, fetcher: up.fetcher, rand: () => 0.5, now: () => Date.now() + 20_000 });
    // No new journal records; just drive delivery of the recovered outbox.
    for (let i = 0; i < 50 && orch2.worker.pendingCount() > 0; i++) await orch2.worker.pump(3_000_000 + i * 100000);
    const ids = up.posts.map((p) => p.event_id);
    expect(new Set(ids).size).toBe(ids.length); // no duplicates
    expect(ids.length).toBe(pendingAfterOutage); // nothing lost across the "restart"
  });
});
