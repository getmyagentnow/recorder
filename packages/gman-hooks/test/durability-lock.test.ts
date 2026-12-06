// Subagent durability across GC + restart, and a real single-critical-section lock hold with
// race-free reclaim under concurrency.

import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureService, appendRecord, gcJournalSegments, listSegments, withAppendLock, readJournal } from "../src";

let dir: string, journal: string, outboxDir: string, counters: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-dur-"));
  journal = path.join(dir, "journal", "records.log");
  outboxDir = path.join(dir, "outbox");
  counters = path.join(dir, "state", "counters.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const NS = "0123456789abcdef";
const HOUR = 60 * 60 * 1000;
const cfg = { settlementMs: 3000, abandonmentMs: 48 * HOUR };
function hook(obj: unknown, atMs: number, seg = 100000) {
  appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify(obj)), { originalBytes: 0, truncated: false, atMs, maxSegmentBytes: seg });
}

describe("long-subagent state survives journal GC + restart", () => {
  it("subagent in an old segment is pinned, survives GC, and restart still reports running", () => {
    const t0 = 1_000_000_000_000;
    const small = 250;
    hook({ session_id: S, hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "Explore" }, t0, small);
    for (let i = 0; i < 6; i++) hook({ session_id: `o-${i}`, hook_event_name: "SessionStart", source: "startup", cwd: "/w" }, t0 + i, small);
    expect(listSegments(journal).length).toBeGreaterThan(1);

    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    svc.settle(t0 + 25 * HOUR);
    expect(svc.metrics().subagentsRunning).toBe(1);
    // The running subagent must pin its start segment (0).
    expect(svc.minOpenSegment()).toBe(0);

    // GC at 25h with the real watermark (includes minOpenSegment) removes nothing.
    const minSafe = Math.min(svc.consumedSegment(), svc.minOpenSegment());
    const gc = gcJournalSegments(journal, { maxAgeMs: 24 * HOUR, now: () => t0 + 25 * HOUR, minSafeSegment: minSafe });
    expect(gc.removedSegments).toBe(0);

    // Full restart: fresh service rebuilds from the (intact) journal.
    const svc2 = new CaptureService(journal, outboxDir, counters, cfg);
    svc2.rebuild();
    svc2.settle(t0 + 25 * HOUR + 1);
    expect(svc2.metrics().subagentsRunning).toBe(1); // Not forgotten

    // Stop arrives → running clears, and the segment is no longer pinned.
    hook({ session_id: S, hook_event_name: "SubagentStop", agent_id: "a1", agent_type: "Explore" }, t0 + 26 * HOUR, small);
    svc2.poll();
    svc2.settle(t0 + 26 * HOUR + 1);
    expect(svc2.metrics().subagentsRunning).toBe(0);
  });

  it("SessionEnd terminalizes its episode's running subagents (not left running 48h)", () => {
    const t0 = 2_000_000_000_000;
    hook({ session_id: S, hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "Explore" }, t0);
    hook({ session_id: S, hook_event_name: "SessionEnd", reason: "clear" }, t0 + HOUR);
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    svc.settle(t0 + HOUR + 1);
    expect(svc.metrics().subagentsRunning).toBe(0); // closed, not lingering
    expect(svc.metrics().subagentsAbandoned).toBe(0);
  });

  it("agent-ID reuse across a resumed episode is tracked distinctly", () => {
    const t0 = 3_000_000_000_000;
    hook({ session_id: S, hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "Explore" }, t0);
    hook({ session_id: S, hook_event_name: "SubagentStop", agent_id: "a1", agent_type: "Explore" }, t0 + 60_000);
    hook({ session_id: S, hook_event_name: "SessionEnd", reason: "clear" }, t0 + 120_000);
    hook({ session_id: S, hook_event_name: "SessionStart", source: "resume", cwd: "/w" }, t0 + 24 * HOUR);
    // Reused agent id "a1" in the new episode — a new running subagent.
    hook({ session_id: S, hook_event_name: "SubagentStart", agent_id: "a1", agent_type: "Explore" }, t0 + 24 * HOUR + 1000);
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    svc.settle(t0 + 24 * HOUR + 2000);
    expect(svc.metrics().subagentsRunning).toBe(1); // the resumed-episode a1 is running
  });
});

describe("proven lock: continuous hold + race-free stale reclaim with a live holder", () => {
  // Child holds one critical section for `holdMs` via withAppendLock (journal dir lock),
  // recording enter/exit timestamps to a shared event log.
  function makeHolder(): string {
    const holder = path.join(dir, "holder.js");
    fs.writeFileSync(
      holder,
      `const fs=require('fs');
       const { withAppendLock } = require(${JSON.stringify(path.join(__dirname, "..", "dist", "index.js"))});
       const jdir=process.argv[2], ev=process.argv[3], id=process.argv[4], holdMs=+process.argv[5];
       withAppendLock(jdir, async () => {
         fs.appendFileSync(ev, JSON.stringify({id, phase:"enter", t:Date.now()})+"\\n");
         await new Promise(r=>setTimeout(r, holdMs));
         fs.appendFileSync(ev, JSON.stringify({id, phase:"exit", t:Date.now()})+"\\n");
       }).then(()=>process.exit(0));`
    );
    return holder;
  }
  const readEvents = (ev: string) =>
    fs.readFileSync(ev, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  function assertSerialized(events: any[], ids: string[]) {
    const intervals = ids.map((id) => ({
      enter: events.find((e) => e.id === id && e.phase === "enter")?.t,
      exit: events.find((e) => e.id === id && e.phase === "exit")?.t,
    })).filter((iv) => iv.enter != null && iv.exit != null).sort((x, y) => x.enter - y.enter);
    expect(intervals.length).toBe(ids.length); // all entered and exited
    for (let i = 1; i < intervals.length; i++) {
      expect(intervals[i].enter).toBeGreaterThanOrEqual(intervals[i - 1].exit - 5); // no overlap
    }
  }

  it("holds one lock continuously; a waiter serializes strictly behind it", async () => {
    const jdir = path.join(dir, "journal");
    fs.mkdirSync(jdir, { recursive: true });
    const ev = path.join(dir, "events.log");
    const holder = makeHolder();
    const run = (id: string, hold: number) =>
      new Promise<void>((r) => spawn("node", [holder, jdir, ev, id, String(hold)]).on("close", () => r()));
    const pA = run("A", 800); // one continuous 800ms hold
    await new Promise((r) => setTimeout(r, 200));
    const pB = run("B", 100);
    await Promise.all([pA, pB]);

    const events = readEvents(ev);
    const aEnter = events.find((e) => e.id === "A" && e.phase === "enter").t;
    const aExit = events.find((e) => e.id === "A" && e.phase === "exit").t;
    expect(aExit - aEnter).toBeGreaterThanOrEqual(700); // genuinely one long section
    assertSerialized(events, ["A", "B"]);
  }, 15000);

  it("deterministic: a stale lock is present, a live holder acquires it, and concurrent contenders never overlap it", async () => {
    const jdir = path.join(dir, "journal");
    fs.mkdirSync(jdir, { recursive: true });
    // Plant a stale lock directory (a crashed owner's abandoned
    // lock) with an mtime far in the past so the library treats it as stale.
    const lockDir = `${jdir}.lock`;
    fs.mkdirSync(lockDir, { recursive: true });
    const old = Date.now() / 1000 - 3600;
    fs.utimesSync(lockDir, old, old);

    const ev = path.join(dir, "stale.log");
    const holder = makeHolder();
    // Launch a live holder that reclaims the stale lock and holds it 700ms, plus
    // several contenders that start simultaneously — all racing the same stale
    // lock. The lock must keep mutual exclusion; assert zero overlap.
    const runs = [
      new Promise<void>((r) => spawn("node", [holder, jdir, ev, "HOLDER", "700"]).on("close", () => r())),
      ...["C1", "C2", "C3", "C4"].map((id) =>
        new Promise<void>((r) => spawn("node", [holder, jdir, ev, id, "120"]).on("close", () => r()))
      ),
    ];
    await Promise.all(runs);

    const events = readEvents(ev);
    assertSerialized(events, ["HOLDER", "C1", "C2", "C3", "C4"]); // no two inside at once
    // The holder's section is a single uninterrupted ~700ms window.
    const h = { enter: events.find((e) => e.id === "HOLDER" && e.phase === "enter").t, exit: events.find((e) => e.id === "HOLDER" && e.phase === "exit").t };
    expect(h.exit - h.enter).toBeGreaterThanOrEqual(650);
    // No contender's critical section falls inside the holder's window.
    for (const id of ["C1", "C2", "C3", "C4"]) {
      const c = { enter: events.find((e) => e.id === id && e.phase === "enter").t, exit: events.find((e) => e.id === id && e.phase === "exit").t };
      const overlaps = c.enter < h.exit && c.exit > h.enter;
      expect(overlaps).toBe(false);
    }
  }, 20000);
});
