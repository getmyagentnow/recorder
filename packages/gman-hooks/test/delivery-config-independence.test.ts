// Capture is independent of delivery: a bad delivery config never blocks capture,
// constructs no worker, and issues zero requests. Plus credential isolation and the
// startup 401/403 rotation-recovery contract (credentialId, not keyPrefix).

import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Orchestrator, resolvePaths, runHook, nodeNamespace, DEFAULT_LIMITS, appendRecord,
  resolveDeliveryConfig, assembleDoctor, credentialIdOf, keyPrefixOf, DeliveryStateController, type Fetcher,
} from "../src";
import { FakeIngest } from "./fake-ingest";

let root: string;
beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-indep-"))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const CLAUDE_SESSION = "521ea96f-f8f1-4ed0-9967-bb781846871a";
const LOOPBACK = "http://127.0.0.1:9999";

async function writeHook(paths: ReturnType<typeof resolvePaths>, ns: string, obj: unknown) {
  await runHook("hook", Readable.from([Buffer.from(JSON.stringify(obj))]), { journalPath: paths.journal, nodeNs: ns, prefixBytes: DEFAULT_LIMITS.hookPrefixBytes, now: () => Date.now() });
}
function writeOtel(paths: ReturnType<typeof resolvePaths>, ns: string, eventName: string, attrs: Record<string, unknown>) {
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": CLAUDE_SESSION, "event.name": eventName, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
  appendRecord(paths.journal, ns, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs: Date.now() });
}
/** A genuinely finalizable session (SessionStart..SessionEnd) so activities reach the outbox. */
async function seedSession(paths: ReturnType<typeof resolvePaths>, ns: string) {
  await writeHook(paths, ns, { session_id: CLAUDE_SESSION, hook_event_name: "SessionStart", source: "startup", cwd: "/w" });
  await writeHook(paths, ns, { session_id: CLAUDE_SESSION, hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/w/a.txt" }, cwd: "/w" });
  writeOtel(paths, ns, "tool_decision", { tool_name: "Read", tool_use_id: "t1", decision: "accept", source: "config" });
  writeOtel(paths, ns, "tool_result", { tool_name: "Read", tool_use_id: "t1", success: "true", duration_ms: "3" });
  await writeHook(paths, ns, { session_id: CLAUDE_SESSION, hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "t1", tool_input: { file_path: "/w/a.txt" }, duration_ms: 3, cwd: "/w" });
  await writeHook(paths, ns, { session_id: CLAUDE_SESSION, hook_event_name: "SessionEnd", reason: "clear" });
}

describe("capture independence from delivery config", () => {
  it("invalid gateway config → capture finalizes to the outbox, zero delivery requests, no worker", async () => {
    const paths = resolvePaths(root);
    const ns = nodeNamespace("indep-a");
    await seedSession(paths, ns);

    const delivery = resolveDeliveryConfig({ targetArg: "not-a-valid-url" }, {} as any, paths);
    expect(delivery.status).toBe("paused");
    const fake = new FakeIngest();
    const orch = new Orchestrator({ paths, delivery, fetcher: fake.fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });

    expect(orch.worker).toBeUndefined(); // no worker, no fallback target
    const res = await orch.drainAll();

    expect(res.finalized).toBeGreaterThan(0); // capture ran
    expect(orch.capture.outbox.counts().pending).toBeGreaterThan(0); // reached the outbox, not just the journal
    expect(fake.callCount).toBe(0); // zero network requests while paused

    const ds = JSON.parse(fs.readFileSync(path.join(paths.root, "delivery-state.json"), "utf8"));
    expect(ds).toEqual({ status: "paused", reason: "gateway_url_invalid" });
    const report = assembleDoctor(paths, { cloudEnabled: false, retentionHours: 24, expectReceiver: false, now: Date.now() });
    expect(report.delivery.paused).toBe(true);
    expect(report.delivery.pausedReason).toBe("gateway_url_invalid");
  });

  it("a corrupt/unknown persisted delivery pause is not resumed by a fresh valid config (fail safe)", async () => {
    const paths = resolvePaths(root);
    fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(paths.root, "delivery-state.json"), "{ corrupt not json", { mode: 0o600 });
    await seedSession(paths, nodeNamespace("corrupt")); // capture still works regardless

    const delivery = resolveDeliveryConfig({ targetArg: LOOPBACK, runtimeKey: "gman_dev_sk_" + "a".repeat(32) }, {} as any, paths);
    expect(delivery.status).toBe("ready");
    const fake = new FakeIngest();
    const orch = new Orchestrator({ paths, delivery, fetcher: fake.fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });

    expect(orch.worker).toBeUndefined(); // an ununderstood prior pause blocks resume
    await orch.drainAll();
    expect(fake.callCount).toBe(0);
    const report = assembleDoctor(paths, { cloudEnabled: false, retentionHours: 24, expectReceiver: false, now: Date.now() });
    expect(report.delivery.paused).toBe(true);
    expect(report.delivery.pausedReason).toBe("unknown");
  });

  it("unknown pause + currently-paused config: it is not overwritten, and repairing the config still stays paused(unknown)", async () => {
    const paths = resolvePaths(root);
    fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(paths.root, "delivery-state.json"), "{ corrupt not json", { mode: 0o600 });
    await seedSession(paths, nodeNamespace("unk-paused"));
    const KEY = "gman_dev_sk_" + "a".repeat(32);
    const ctrl = new DeliveryStateController(path.join(paths.root, "delivery-state.json"));

    // Restart 1: current config also paused (external HTTPS + flag off → cloud_forwarding_disabled).
    const d1 = resolveDeliveryConfig({ targetArg: "https://gw.example.com", runtimeKey: KEY }, {} as any, paths);
    expect(d1.status).toBe("paused");
    const f1 = new FakeIngest();
    const o1 = new Orchestrator({ paths, delivery: d1, fetcher: f1.fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });
    expect(o1.worker).toBeUndefined();
    await o1.drainAll();
    // The unknown pause must not have been overwritten with the recoverable known reason.
    expect(ctrl.read()).toEqual({ status: "paused", reason: "unknown" });

    // Restart 2: repair the config (flag on + valid key → ready). Delivery must still be paused(unknown).
    const d2 = resolveDeliveryConfig({ targetArg: "https://gw.example.com", runtimeKey: KEY }, { GMAN_ENABLE_CLOUD_FORWARDING: "1" } as any, paths);
    expect(d2.status).toBe("ready");
    const f2 = new FakeIngest();
    const o2 = new Orchestrator({ paths, delivery: d2, fetcher: f2.fetcher, rand: () => 0.5, now: () => Date.now() + 20_000 });
    expect(o2.worker).toBeUndefined(); // unknown still wins after a valid repair
    await o2.drainAll();
    expect(f2.callCount).toBe(0);
    const report = assembleDoctor(paths, { cloudEnabled: true, retentionHours: 24, expectReceiver: false, now: Date.now() });
    expect(report.delivery.paused).toBe(true);
    expect(report.delivery.pausedReason).toBe("unknown");
  });

  it("ready config → worker constructed, Bearer delivered, credential absent from every non-source artifact", async () => {
    const paths = resolvePaths(root);
    const ns = nodeNamespace("indep-b");
    await seedSession(paths, ns);

    const KEY = "gman_dev_sk_" + "a".repeat(32);
    const seenAuth: (string | undefined)[] = [];
    const fetcher: Fetcher = async (_url, init) => { seenAuth.push(init.headers["Authorization"]); return { status: 200 }; };
    const delivery = resolveDeliveryConfig({ targetArg: LOOPBACK, runtimeKey: KEY }, {} as any, paths);
    expect(delivery.status).toBe("ready");
    const orch = new Orchestrator({ paths, delivery, fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });

    expect(orch.worker).toBeDefined();
    await orch.drainAll();
    expect(seenAuth.length).toBeGreaterThan(0);
    expect(seenAuth.every((a) => a === `Bearer ${KEY}`)).toBe(true);

    // The key (runtime source) must live only in memory — never in any on-disk artifact
    // (no credential file was written in this test). Recursively scan the whole root.
    const scan = (base: string): void => {
      for (const name of fs.readdirSync(base)) {
        const p = path.join(base, name);
        const st = fs.lstatSync(p);
        if (st.isDirectory()) scan(p);
        else if (st.isFile()) expect(fs.readFileSync(p, "utf8")).not.toContain("gman_dev_sk_");
      }
    };
    scan(paths.root);
  });
});

describe("startup 401/403 rotation recovery (credentialId, not keyPrefix)", () => {
  // Two different valid keys that share the same 8-char display prefix (adversarial).
  const K1 = "gman_dev_sk_abcdef01" + "0".repeat(24);
  const K2 = "gman_dev_sk_abcdef01" + "1".repeat(24);

  async function seeded(): Promise<ReturnType<typeof resolvePaths>> {
    const paths = resolvePaths(root);
    await seedSession(paths, nodeNamespace("rot"));
    return paths;
  }

  it("403 pauses; restart with same credentialId stays paused; a changed key (same prefix) resumes", async () => {
    const paths = await seeded();
    expect(keyPrefixOf(K1)).toBe(keyPrefixOf(K2)); // identical display prefix
    expect(credentialIdOf(K1)).not.toBe(credentialIdOf(K2));

    // 1) 403 → worker pauses, records the rejected credentialId.
    const d1 = resolveDeliveryConfig({ targetArg: LOOPBACK, runtimeKey: K1 }, {} as any, paths);
    const rej = new FakeIngest({ scriptStatus: () => 403 });
    const o1 = new Orchestrator({ paths, delivery: d1, fetcher: rej.fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });
    await o1.drainAll();
    expect(o1.worker!.snapshot().paused).toBe(true);
    expect(o1.worker!.snapshot().pausedReason).toBe("credential_rejected_403");
    expect(rej.posts).toHaveLength(0);
    const pending = o1.capture.outbox.counts().pending;
    expect(pending).toBeGreaterThan(0); // queue retained

    // 2) Restart with the same key → stays paused, delivers nothing.
    const same = new FakeIngest();
    const o2 = new Orchestrator({ paths, delivery: resolveDeliveryConfig({ targetArg: LOOPBACK, runtimeKey: K1 }, {} as any, paths), fetcher: same.fetcher, rand: () => 0.5, now: () => Date.now() + 20_000 });
    expect(o2.worker!.snapshot().paused).toBe(true); // same credentialId → still paused
    await o2.drainAll();
    expect(same.callCount).toBe(0);

    // 3) Restart with a changed key (same display prefix, different credentialId) → resumes + delivers.
    const rotated = new FakeIngest({ idempotent: true });
    const o3 = new Orchestrator({ paths, delivery: resolveDeliveryConfig({ targetArg: LOOPBACK, runtimeKey: K2 }, {} as any, paths), fetcher: rotated.fetcher, rand: () => 0.5, now: () => Date.now() + 30_000 });
    expect(o3.worker!.snapshot().paused).toBe(false); // credentialId changed → cleared
    for (let i = 0; i < 50 && o3.worker!.pendingCount() > 0; i++) await o3.worker!.pump(3_000_000 + i * 100000);
    expect(rotated.posts.length).toBe(pending); // recovered queue delivered, nothing lost
  });

  it("missing current credentialId cannot prove rotation → 401/403 pause is retained", async () => {
    const paths = await seeded();
    // 1) 403 pause with a recorded rejected credentialId.
    const rej = new FakeIngest({ scriptStatus: () => 403 });
    const o1 = new Orchestrator({ paths, delivery: resolveDeliveryConfig({ targetArg: LOOPBACK, runtimeKey: K1 }, {} as any, paths), fetcher: rej.fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });
    await o1.drainAll();
    expect(o1.worker!.snapshot().paused).toBe(true);
    // 2) Restart with a loopback+absent config → ready but no credentialId → cannot prove rotation.
    const noId = resolveDeliveryConfig({ targetArg: LOOPBACK }, {} as any, paths);
    expect(noId.status).toBe("ready");
    if (noId.status === "ready") expect(noId.credentialId).toBeUndefined();
    const same = new FakeIngest();
    const o2 = new Orchestrator({ paths, delivery: noId, fetcher: same.fetcher, rand: () => 0.5, now: () => Date.now() + 20_000 });
    expect(o2.worker!.snapshot().paused).toBe(true); // retained
    await o2.drainAll();
    expect(same.callCount).toBe(0);
  });

  it("missing recorded rejectedCredentialId cannot prove rotation → pause retained", async () => {
    const paths = await seeded();
    fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 });
    // A credential-rejection pause with no rejectedCredentialId recorded.
    fs.writeFileSync(path.join(paths.root, "worker-state.json"), JSON.stringify({ delivered: 0, quarantined: 0, retries: 0, paused: true, pausedReason: "credential_rejected_401" }), { mode: 0o600 });
    const d = resolveDeliveryConfig({ targetArg: LOOPBACK, runtimeKey: K2 }, {} as any, paths);
    const fake = new FakeIngest();
    const o = new Orchestrator({ paths, delivery: d, fetcher: fake.fetcher, rand: () => 0.5, now: () => Date.now() + 10_000 });
    expect(o.worker!.snapshot().paused).toBe(true); // no recorded id ⇒ cannot prove a change
    await o.drainAll();
    expect(fake.callCount).toBe(0);
  });
});
