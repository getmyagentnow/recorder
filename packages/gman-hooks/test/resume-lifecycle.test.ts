// Correctness: resumed sessions, safe drain, genuine concurrency +
// lock ownership, and long-subagent lifecycle.

import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureService, appendRecord, readJournal, listSegments } from "../src";

let dir: string, journal: string, outboxDir: string, counters: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-resume-"));
  journal = path.join(dir, "journal", "records.log");
  outboxDir = path.join(dir, "outbox");
  counters = path.join(dir, "state", "counters.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const NS = "0123456789abcdef";
const HOUR = 60 * 60 * 1000;
const cfg = { settlementMs: 3000, abandonmentMs: 48 * HOUR };
function hook(obj: unknown, atMs: number) {
  appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify(obj)), { originalBytes: 0, truncated: false, atMs });
}
function otel(eventName: string, attrs: Record<string, unknown>, atMs: number) {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
  appendRecord(journal, NS, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs });
}

describe("resumed session does not permanently close", () => {
  it("a tool started after --resume stays running and later emits its true terminal (incremental)", () => {
    const t0 = 1_000_000_000_000;
    hook({ session_id: S, hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, t0);
    hook({ session_id: S, hook_event_name: "SessionEnd", reason: "clear" }, t0 + 10);
    // One day later: resume + a new tool.
    hook({ session_id: S, hook_event_name: "SessionStart", source: "resume", cwd: "/w" }, t0 + 24 * HOUR);
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "resumed", tool_input: { command: "x" }, cwd: "/w" }, t0 + 24 * HOUR + 1000);

    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    // Tick right after resume — the resumed tool must not be finalized as unknown.
    const out = svc.settle(t0 + 24 * HOUR + 2000);
    const resumedCall = out.find((i) => (i.activity as any).activity_type === "tool.call");
    expect(resumedCall).toBeUndefined(); // still open, not emitted
    expect(svc.metrics().running).toBe(1);

    // Its real success arrives later → success.
    otel("tool_result", { tool_name: "Bash", tool_use_id: "resumed", success: "true" }, t0 + 25 * HOUR);
    svc.poll();
    const out2 = svc.settle(t0 + 25 * HOUR + 3001);
    const call = out2.find((i) => (i.activity as any).activity_type === "tool.call")!;
    expect(call).toBeDefined();
    expect((call.activity as any).execution_status).toBe("success");
  });

  it("survives a full process restart across the multi-day gap (rebuild)", () => {
    const t0 = 2_000_000_000_000;
    hook({ session_id: S, hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, t0);
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "pre-resume", tool_input: {}, cwd: "/w" }, t0 + 5); // unfinished earlier-episode tool
    hook({ session_id: S, hook_event_name: "SessionEnd", reason: "clear" }, t0 + 100);
    hook({ session_id: S, hook_event_name: "SessionStart", source: "resume", cwd: "/w" }, t0 + 24 * HOUR);
    hook({ session_id: S, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "post-resume", tool_input: {}, cwd: "/w" }, t0 + 24 * HOUR + 5);

    // Fresh process rebuilds the whole journal.
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    const out = svc.settle(t0 + 24 * HOUR + 6);
    // The earlier-episode unfinished tool closes (orphan). The post-resume tool stays open.
    const kinds = out.map((i) => (i.activity as any).activity_type);
    expect(kinds.filter((k) => k === "tool.call").length).toBe(1); // only the pre-resume one closed
    expect(svc.metrics().running).toBe(1); // post-resume tool still running
  });
});

describe("long subagent lifecycle", () => {
  it("a subagent started without a stop is tracked as running, then not-running after stop", () => {
    const t0 = 3_000_000_000_000;
    hook({ session_id: S, hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "Explore" }, t0);
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    svc.settle(t0 + HOUR);
    expect(svc.metrics().subagentsRunning).toBe(1);
    expect(svc.metrics().subagentsAbandoned).toBe(0);
    // Stop arrives 3 hours later.
    hook({ session_id: S, hook_event_name: "SubagentStop", agent_id: "a1", agent_type: "Explore" }, t0 + 3 * HOUR);
    svc.poll();
    svc.settle(t0 + 3 * HOUR + 1);
    expect(svc.metrics().subagentsRunning).toBe(0);
  });

  it("a subagent running past the abandonment window is marked abandoned", () => {
    const t0 = 4_000_000_000_000;
    hook({ session_id: S, hook_event_name: "SubagentStart", agent_id: "a2", agent_type: "Explore" }, t0);
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    svc.settle(t0 + 49 * HOUR); // past 48h
    expect(svc.metrics().subagentsAbandoned).toBe(1);
    expect(svc.metrics().subagentsRunning).toBe(0);
  });
});

describe("genuinely concurrent writers + safe lock ownership", () => {
  it("N writers started behind a barrier each write M records; every id recovered once", async () => {
    const N = 12, M = 4;
    const writer = path.join(dir, "cwriter.js");
    const barrier = path.join(dir, "GO");
    fs.writeFileSync(
      writer,
      `const fs=require('fs');
       const { appendRecordSafe } = require(${JSON.stringify(path.join(__dirname, "..", "dist", "index.js"))});
       const journal=process.argv[2], base=process.argv[3], barrier=process.argv[4], M=+process.argv[5];
       (async () => {
         // Spin until the barrier file appears → all children start together.
         while(!fs.existsSync(barrier)){ await new Promise(r=>setTimeout(r,1)); }
         const ids=[];
         for(let i=0;i<M;i++){
           const r=await appendRecordSafe(journal,"0123456789abcdef","hook",
             Buffer.from(JSON.stringify({session_id:"s",hook_event_name:"SessionStart",source:"startup",w:base,i})),
             {originalBytes:1,truncated:false,atMs:Date.now(),maxSegmentBytes:500});
           if(!r.rejected) ids.push(r.capture_id);
         }
         process.stdout.write(ids.join(','));
       })();`
    );
    // Launch all children first (they block on the barrier), then release together.
    const procs = Array.from({ length: N }, (_, i) => {
      const p = spawn("node", [writer, journal, String(i), barrier, String(M)]);
      let out = "";
      p.stdout.on("data", (c) => (out += c));
      return new Promise<string[]>((resolve) => p.on("close", () => resolve(out.split(",").filter(Boolean))));
    });
    // Small delay so every child is spinning on the barrier, then release.
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(barrier, "go");
    const results = await Promise.all(procs);

    const allIds = results.flat();
    expect(allIds.length).toBe(N * M); // every write acknowledged
    const idSet = new Set(allIds);
    expect(idSet.size).toBe(N * M); // unique
    const recovered = readJournal(journal).records.map((r) => r.header.capture_id);
    expect(recovered.length).toBe(recovered.length && new Set(recovered).size); // no dup/torn
    for (const id of idSet) expect(recovered).toContain(id); // none lost under contention
    expect(listSegments(journal).length).toBeGreaterThan(1); // rotation happened concurrently
  }, 20000);

  it("two concurrent multi-record writers both fully survive (journal lock serialization)", async () => {
    const bump = path.join(dir, "bumper.js");
    fs.writeFileSync(
      bump,
      `const { appendRecordSafe } = require(${JSON.stringify(path.join(__dirname, "..", "dist", "index.js"))});
       const journal=process.argv[2], id=process.argv[3];
       (async () => {
         const ids=[];
         for(let i=0;i<10;i++){
           const r=await appendRecordSafe(journal,"0123456789abcdef","hook",Buffer.from(JSON.stringify({session_id:"s",hook_event_name:"SessionStart",source:"startup",id,i})),{originalBytes:1,truncated:false,atMs:Date.now(),maxSegmentBytes:120});
           if(!r.rejected) ids.push(r.capture_id);
         }
         process.stdout.write(ids.join(','));
       })();`
    );
    const run = (id: string) =>
      new Promise<string[]>((resolve) => {
        const p = spawn("node", [bump, journal, id]);
        let out = ""; p.stdout.on("data", (c) => (out += c));
        p.on("close", () => resolve(out.split(",").filter(Boolean)));
      });
    const [a, b] = await Promise.all([run("A"), run("B")]);
    const recovered = readJournal(journal).records.map((r) => r.header.capture_id);
    expect(recovered.length).toBe(new Set(recovered).size); // no duplicates / torn frames
    for (const id of [...a, ...b]) expect(recovered).toContain(id); // every accepted write survived
    expect(listSegments(journal).length).toBeGreaterThan(1); // concurrent rotation
  }, 20000);
});
