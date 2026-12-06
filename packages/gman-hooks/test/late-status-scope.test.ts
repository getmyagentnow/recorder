// Regression: `lateRecords` is a per-daemon-life observation, so status must never attribute a
// previous daemon's count to a new one. It is published only in the fresh heartbeat, is absent from
// the durable finality-state counters, and is trusted only when the heartbeat's token matches the
// live pidfile — a stale/absent/foreign heartbeat is reported as "unknown", not an old value.
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureService, appendRecord } from "../src";
import { Orchestrator } from "../src/runtime/orchestrator";
import { assembleDoctor } from "../src/status/doctor";
import { resolvePaths } from "../src/config";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-latescope-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const writeJson = (f: string, o: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, JSON.stringify(o), { mode: 0o600 }); };
const heartbeat = (o: unknown) => writeJson(path.join(root, "heartbeat.json"), o);
const pidfile = (token: string) => writeJson(path.join(root, "daemon.pid"), { pid: 4242, token, startedMs: 1 });
const doctor = (now: number) => assembleDoctor(resolvePaths(root), { retentionHours: 24, expectReceiver: true, now });
const NOW = 1_000_000;

describe("late is scoped to the live daemon instance (fresh heartbeat + matching pidfile)", () => {
  it("a fresh heartbeat whose token matches the pidfile surfaces this daemon's late count", () => {
    heartbeat({ pid: 4242, updatedMs: NOW - 500, receiverListening: true, token: "aa", lateObservedByDaemon: 3 });
    pidfile("aa");
    expect(doctor(NOW).finality.lateObservedByCurrentDaemon).toBe(3);
  });

  it("a stale heartbeat reports unknown even though it carries a count", () => {
    heartbeat({ pid: 4242, updatedMs: NOW - 60_000, receiverListening: true, token: "aa", lateObservedByDaemon: 7 });
    pidfile("aa");
    expect(doctor(NOW).finality.lateObservedByCurrentDaemon).toBe("unknown");
  });

  it("an absent heartbeat reports unknown", () => {
    expect(doctor(NOW).finality.lateObservedByCurrentDaemon).toBe("unknown");
  });

  it("a fresh heartbeat whose token does not match the pidfile (departed daemon) reports unknown", () => {
    heartbeat({ pid: 1, updatedMs: NOW - 500, receiverListening: true, token: "aa", lateObservedByDaemon: 7 });
    pidfile("bb"); // the live daemon is B; the lingering heartbeat is A's
    expect(doctor(NOW).finality.lateObservedByCurrentDaemon).toBe("unknown");
  });

  it("a fresh heartbeat with a count but no pidfile reports unknown", () => {
    heartbeat({ pid: 1, updatedMs: NOW - 500, receiverListening: true, token: "aa", lateObservedByDaemon: 7 });
    expect(doctor(NOW).finality.lateObservedByCurrentDaemon).toBe("unknown");
  });

  it("restart leak guard: a legacy durable finality-state count is never surfaced without a live daemon", () => {
    writeJson(resolvePaths(root).finalityState, { corruptRecords: 0, orphaned: 0, lateRecords: 99 });
    expect(doctor(NOW).finality.lateObservedByCurrentDaemon).toBe("unknown"); // NOT 99
  });
});

describe("real Orchestrator.writeHeartbeat does not carry a prior instance's count across a token change", () => {
  it("old token-A heartbeat (late=7) → new daemon B's initial heartbeat (no late passed) must reset to 0, and Doctor reports 0 not 7", () => {
    // Daemon A left a fresh heartbeat with a nonzero late count (the exact restart-merge hazard).
    heartbeat({ pid: 1, updatedMs: NOW - 100, receiverListening: true, token: "aa", lateObservedByDaemon: 7, deliveryTargetClass: "loopback", cloudForwardingConfigured: false });

    // Daemon B starts and writes its initial heartbeat through the real merge path — supplying a new
    // token but no late value, which previously refreshed A's 7 under B's token + fresh timestamp.
    const orch = new Orchestrator({ paths: resolvePaths(root), now: () => NOW });
    orch.writeHeartbeat({ token: "bb", receiverListening: true, receiverPort: 1 });

    const hb = JSON.parse(fs.readFileSync(path.join(root, "heartbeat.json"), "utf8"));
    expect(hb.token).toBe("bb");
    expect(hb.lateObservedByDaemon).toBe(0); // token boundary reset it — not inherited 7

    pidfile("bb");
    expect(doctor(NOW).finality.lateObservedByCurrentDaemon).toBe(0); // never attributes A's 7 to B
  });

  it("within one instance, a later heartbeat that omits the late value carries the prior value forward", () => {
    const orch = new Orchestrator({ paths: resolvePaths(root), now: () => NOW });
    orch.writeHeartbeat({ token: "bb", receiverListening: true, lateObservedByDaemon: 5 });
    orch.writeHeartbeat({ token: "bb", receiverListening: true }); // same instance, no late passed
    const hb = JSON.parse(fs.readFileSync(path.join(root, "heartbeat.json"), "utf8"));
    expect(hb.lateObservedByDaemon).toBe(5); // within-life carry (not reset)
  });
});

describe("the durable counters file does not persist lateRecords", () => {
  it("after a live daemon observes a genuinely-late record, the state file carries no late count", () => {
    const journal = path.join(root, "journal", "records.log");
    const outboxDir = path.join(root, "outbox");
    const counters = resolvePaths(root).finalityState;
    const NS = "0123456789abcdef";
    const cfg = { settlementMs: 1000, abandonmentMs: 60000 };
    const S = "521ea96f-f8f1-4ed0-9967-bb781846871a";
    const otel = (eventName: string, attrs: Record<string, unknown>, atMs: number) => {
      const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": S, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
      appendRecord(journal, NS, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs });
    };

    otel("api_request", { request_id: "r1", model: "m" }, 1000);
    const svc = new CaptureService(journal, outboxDir, counters, cfg);
    svc.rebuild();
    svc.settle(3000);
    otel("assistant_response", { request_id: "r1" }, 4000);
    svc.poll();
    expect(svc.metrics().lateRecords).toBe(1);
    svc.settle(6000);

    const persisted = JSON.parse(fs.readFileSync(counters, "utf8"));
    expect("lateRecords" in persisted).toBe(false); // NEVER durable
    expect(persisted).toHaveProperty("corruptRecords");
    expect(persisted).toHaveProperty("orphaned");
  });
});
