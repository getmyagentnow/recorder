// Read-only finality reconciliation and daemon-observed delivery status. A live
// install once reported `open 78` after a completed, drained
// session, and `cloud forwarding: disabled` from a shell that was not the daemon.

import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import { FinalityEngine, classifyBucketDurability } from "../src";
import type { JournalRecord } from "../src";
import { Orchestrator } from "../src/runtime/orchestrator";
import { assembleDoctor, renderDoctor } from "../src/status/doctor";
import { resolvePaths } from "../src/config";

const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
let seq = 0;
function jr(kind: "hook" | "otlp-logs", obj: unknown, atMs: number, offset?: number, segment = 0): JournalRecord {
  return {
    header: { v: 1, capture_id: `n.${seq++}`, kind, original_bytes: 0, truncated: false, at_ms: atMs },
    payload: Buffer.from(JSON.stringify(obj)),
    offset: offset ?? seq * 100,
    segment,
  };
}
function otlpLog(eventName: string, attrs: Record<string, unknown>) {
  return {
    resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }],
  };
}
// A completed tool (PreToolUse + terminal tool_result) → exactly one tool.call activity.
function completedTool(tid: string, atMs: number): JournalRecord[] {
  return [
    jr("hook", { session_id: S, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: tid, tool_input: { file_path: "/w/a.txt" }, cwd: "/w" }, atMs),
    jr("otlp-logs", otlpLog("tool_result", { tool_name: "Read", tool_use_id: tid, success: "true", duration_ms: "3" }), atMs + 10),
  ];
}
function eventIdOf(records: JournalRecord[]): string {
  const probe = new FinalityEngine({ settlementMs: 0, abandonmentMs: 1000 });
  records.forEach((r) => probe.addJournalRecord(r));
  const out = probe.tick(1e12);
  return (out[0].activity as any).event_id as string;
}

describe("read-only finality reconciliation (the `open 78` bug)", () => {
  it("resolves delivered buckets, keeps genuinely-open/running/partial/zero-output honestly open", () => {
    const t1 = completedTool("t1", 1000); // delivered in a prior run → durable
    const t3 = completedTool("t3", 3000); // finalized-shaped but NOT delivered → still open
    const t1Id = eventIdOf(t1);

    const eng = new FinalityEngine({ settlementMs: 2000, abandonmentMs: 48 * 3600 * 1000 });
    t1.forEach((r) => eng.addJournalRecord(r));
    // t2: PreToolUse only, no terminal → genuinely running.
    eng.addJournalRecord(jr("hook", { session_id: S, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t2", tool_input: {}, cwd: "/w" }, 2000));
    // meta: an OTel meta event buckets but normalizes to no activity. It is a positively-recognized
    // intentional-zero-output family (hook_meta) → suppressed, not an open/zero-output alarm.
    eng.addJournalRecord(jr("otlp-logs", otlpLog("hook_registered", {}), 2500));
    t3.forEach((r) => eng.addJournalRecord(r));

    // Snapshot engine state to prove reconciliation is pure (no mutation).
    const before = eng.metrics();
    const emittedBefore = eng.emittedIds().length;

    const durable = new Set([t1Id]); // only t1 was durably terminal/pending
    const recon = eng.reconcileOpen(durable);

    // t1 resolved (durable); meta suppressed (intentional zero-output); t2 (running) + t3 (partial) open.
    expect(recon.open).toBe(2);
    expect(recon.running).toBe(1);      // only t2 has no terminal
    expect(recon.zeroOutput).toBe(0);   // meta is intentional zero-output — not counted
    expect(recon.approximate).toBe(false);

    // Purity: nothing mutated by the read-only reconcile.
    const after = eng.metrics();
    expect(after.openBuckets).toBe(before.openBuckets); // still counts all 4 (none finalized)
    expect(after.openBuckets).toBe(4);
    expect(eng.emittedIds().length).toBe(emittedBefore);
  });

  it("a single-activity bucket whose id is not durable stays open", () => {
    const t1 = completedTool("only", 1000);
    const eng = new FinalityEngine({ settlementMs: 2000, abandonmentMs: 48 * 3600 * 1000 });
    t1.forEach((r) => eng.addJournalRecord(r));
    // durable set is missing this bucket's id → not resolved.
    const recon = eng.reconcileOpen(new Set<string>());
    expect(recon.open).toBe(1);
  });

  it("pure seam: a bucket producing multiple ids stays open when only a subset is durable", () => {
    const durable = new Set(["a", "b"]);
    // The approved rule proven directly at the decision seam with >1 produced id:
    expect(classifyBucketDurability(["a", "b", "c"], durable)).toBe("open");     // c not yet durable
    expect(classifyBucketDurability(["a", "b"], durable)).toBe("resolved");      // every id durable
    expect(classifyBucketDurability(["a"], durable)).toBe("resolved");           // sole id durable
    expect(classifyBucketDurability(["c"], durable)).toBe("open");               // none durable
    expect(classifyBucketDurability(["a", "c"], durable)).toBe("open");          // partial subset
    expect(classifyBucketDurability([], durable)).toBe("zero_output");           // no activities produced
  });

  it("caps the scan and reports approximate without inspecting every bucket", () => {
    const eng = new FinalityEngine({ settlementMs: 2000, abandonmentMs: 48 * 3600 * 1000 });
    for (let i = 0; i < 5; i++) completedTool(`c${i}`, 1000 + i).forEach((r) => eng.addJournalRecord(r));
    const recon = eng.reconcileOpen(new Set<string>(), 1);
    expect(recon.approximate).toBe(true);
    expect(recon.open).toBe(5); // all counted open (uninspected past the cap)
  });
});

describe("daemon-observed delivery status (heartbeat config + live worker state)", () => {
  const mkRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "gman-doctor-"));
  const writeJson = (f: string, o: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };

  it("combines start-time config (heartbeat) with the current live pause (worker-state)", () => {
    const root = mkRoot();
    const now = 1_000_000;
    // Daemon started ready+external with forwarding configured…
    writeJson(path.join(root, "heartbeat.json"), { pid: 1, updatedMs: now - 500, receiverListening: true, receiverPort: 4300, deliveryTargetClass: "external", cloudForwardingConfigured: true });
    // …then a 401 paused delivery at runtime (persisted to worker-state).
    writeJson(path.join(root, "worker-state.json"), { paused: true, pausedReason: "credential_rejected_401", delivered: 31, retries: 2, quarantined: 0 });

    const r = assembleDoctor(resolvePaths(root), { retentionHours: 24, expectReceiver: true, now });
    expect(r.deliveryMode.targetClass).toBe("external");        // from heartbeat
    expect(r.deliveryMode.cloudForwardingConfigured).toBe(true); // from heartbeat
    expect(r.deliveryMode.current).toBe("paused");               // from live worker-state
    expect(r.delivery.pausedReason).toBe("credential_rejected_401");
  });

  it("a stale/absent heartbeat reports unknown/not_running — never the observer env", () => {
    const root = mkRoot();
    const now = 1_000_000;
    // Heartbeat is far older than the staleness window.
    writeJson(path.join(root, "heartbeat.json"), { pid: 1, updatedMs: now - 60_000, receiverListening: true, deliveryTargetClass: "external", cloudForwardingConfigured: true });
    const r = assembleDoctor(resolvePaths(root), { retentionHours: 24, expectReceiver: true, now });
    expect(r.deliveryMode.current).toBe("not_running");
    expect(r.deliveryMode.targetClass).toBe("unknown");
    expect(r.deliveryMode.cloudForwardingConfigured).toBe("unknown");
  });

  it("heartbeat records config enums only — never the apiKey, credentialId, or origin", () => {
    const root = mkRoot();
    const SECRET = "gman_dev_sk_" + "a".repeat(32);
    const CRED_ID = "b".repeat(64);
    const ORIGIN = "https://ingest.secret-host.example.com";
    // A ready, external delivery config carrying a real secret + credentialId + origin.
    const orch = new Orchestrator({
      paths: resolvePaths(root),
      env: { GMAN_ENABLE_CLOUD_FORWARDING: "1" } as any,
      delivery: { status: "ready", target: { baseUrl: ORIGIN, apiKey: SECRET }, credentialId: CRED_ID },
      now: () => 5_000_000,
    });
    orch.writeHeartbeat({ receiverListening: true, receiverPort: 4321 });

    const hbRaw = fs.readFileSync(path.join(root, "heartbeat.json"), "utf8");
    const hb = JSON.parse(hbRaw);
    // The useful config is present…
    expect(hb.deliveryTargetClass).toBe("external");
    expect(hb.cloudForwardingConfigured).toBe(true);
    // …and none of the secret material is, anywhere in the file.
    for (const leak of [SECRET, CRED_ID, ORIGIN, "ingest.secret-host", "apiKey", "credentialId"]) {
      expect(hbRaw.includes(leak), `heartbeat leaked: ${leak}`).toBe(false);
    }
    // And the rendered status likewise carries no secret.
    const now = 5_000_000;
    const rendered = renderDoctor(assembleDoctor(resolvePaths(root), { retentionHours: 24, expectReceiver: true, now }));
    for (const leak of [SECRET, CRED_ID, ORIGIN]) expect(rendered.includes(leak)).toBe(false);
    expect(rendered).toMatch(/delivery mode.*target external.*cloud forwarding configured/);
  });
});
