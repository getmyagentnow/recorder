// Daemon lifecycle + rotation proofs: port allocation/classification,
// foreground start/stop, evidence-driven daemon state, current-daemon-bound
// ingest proof vs auth-only probes, the full staged→finalized rotation state
// machine against a live in-process daemon, and lock discipline. Every daemon
// started here is stopped in a finally; every check uses a unique GMAN_HOME.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { installManagedRuntime } from "../lifecycle/managed-runtime.ts";
import { computeDirChecksum } from "../lifecycle/promote.ts";
import { CLAUDE_CODE_ADAPTER } from "../adapter/registry.ts";
import { installSettings } from "../lifecycle/settings-install.ts";
import { allocateReceiverPort, probeBindable, readReceiverPort, classifyRecordedPort, ReceiverConfigError } from "../runtime/receiver-config.ts";
import { startForegroundUnderLock, daemonState, authProbe, runDaemonChild, DaemonControlError } from "../daemon/control.ts";
import { readAcceptedSecrets, readTraffic, makeReceiverAdapter } from "../settings/rotation-adapters.ts";
import { rotateStage, rotateFinalize, RotateError, rotationPhase } from "../lifecycle/rotate.ts";
import { fingerprint } from "../settings/secret-placement.ts";
import { readManifest } from "../runtime/manifest.ts";

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const SECRET = "LOOPBACK_SECRET_VALUE_123";
const env = (o: Record<string, string> = {}) => o as unknown as NodeJS.ProcessEnv;
/** Kill a disposable child and consume its exit event — a zombie still answers kill(pid, 0). */
const reapNow = async (c: { kill: (s: string) => void; exitCode: number | null; signalCode: string | null; once: (e: string, f: () => void) => void }) => {
  try {
    c.kill("SIGKILL");
  } catch {
    /* gone */
  }
  if (c.exitCode === null && c.signalCode === null) await new Promise<void>((r) => c.once("exit", () => r()));
};
const git = (a: string[], cwd: string) => execFileSync("git", a, { cwd, stdio: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** POST a real (ingestible) OTLP body with a secret; returns the status code. */
function otlpPost(port: number, secret: string, body = '{"resourceLogs":[]}'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/logs", agent: false, headers: { "x-gman-local-secret": secret, "content-type": "application/json", connection: "close" }, timeout: 3000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(body);
  });
}

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-daemon-"));
  let n = 0;
  let seq = 0;
  function makeRepo(base: string) {
    const repo = path.join(base, "repo");
    fs.mkdirSync(repo, { recursive: true });
    git(["init", "-q", "-b", "trunk"], repo);
    git(["config", "user.email", "t@t"], repo);
    git(["config", "user.name", "t"], repo);
    const empty = path.join(base, "empty");
    fs.writeFileSync(empty, "");
    git(["config", "core.excludesFile", empty], repo);
    fs.writeFileSync(path.join(repo, "README.md"), "x\n");
    git(["add", "."], repo);
    git(["commit", "-q", "-m", "init"], repo);
    return repo;
  }
  function stage(L: GmanLayout, tag: string) {
    const dir = path.join(L.stagingDir, `stage.${seq++}`);
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "bin", "gman"), `#!/usr/bin/env node\nconsole.log('${tag}')\n`, { mode: 0o755 });
    fs.chmodSync(path.join(dir, "bin", "gman"), 0o755);
    return { dir, sum: computeDirChecksum(dir) };
  }
  /** Fully enrolled scene: managed runtime + settings with an allocated endpoint port. */
  async function scene() {
    const base = path.join(tmp, `d${n++}`);
    const repo = makeRepo(base);
    const gmanParent = path.join(base, "home");
    fs.mkdirSync(gmanParent, { recursive: true, mode: 0o700 });
    const L = ensureLayout(path.join(gmanParent, ".gman"));
    const s = stage(L, "v1");
    await installManagedRuntime({ L, version: "1.0.0", stagedDir: s.dir, expectedChecksum: s.sum, selfTest: () => {} });
    const port = await allocateReceiverPort();
    installSettings({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, secret: SECRET, endpointPort: port });
    return { repo, L, port };
  }

  try {
    await check("port: pure allocation probes a free port; recorded port validated + classified", async () => {
      const { L, port } = await scene();
      assert.strictEqual(readReceiverPort(L), port, "the transaction recorded the allocated port");
      // available → preserve; occupied-by-other → refuse; absent → allocate
      let d = await classifyRecordedPort(L, () => false);
      assert.deepStrictEqual(d, { action: "preserve", port, reason: "available" });
      const blocker = net.createServer();
      await new Promise<void>((r) => blocker.listen(port, "127.0.0.1", () => r()));
      try {
        d = await classifyRecordedPort(L, () => false);
        assert.deepStrictEqual(d, { action: "refuse", port, reason: "occupied_by_other" });
        // held by the verified current daemon → preserve (never reallocate under a live daemon)
        d = await classifyRecordedPort(L, (p) => p === port);
        assert.deepStrictEqual(d, { action: "preserve", port, reason: "held_by_current_daemon" });
      } finally {
        await new Promise<void>((r) => blocker.close(() => r()));
      }
      // corrupt receiver.json → fail closed, file preserved
      fs.writeFileSync(path.join(L.stateDir, "receiver.json"), "{ nope", { mode: 0o600 });
      assert.throws(() => readReceiverPort(L), ReceiverConfigError);
      assert.strictEqual(fs.readFileSync(path.join(L.stateDir, "receiver.json"), "utf8"), "{ nope", "corrupt port authority preserved");
    });

    await check("settings carry the endpoint + per-key ownership; local env points at the recorded port", async () => {
      const { repo, L, port } = await scene();
      const local = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
      assert.strictEqual(local.env.OTEL_EXPORTER_OTLP_ENDPOINT, `http://127.0.0.1:${port}`);
      assert.strictEqual(local.env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
      assert.strictEqual(local.env.OTEL_METRICS_EXPORTER, "none", "metrics disabled (receiver has no /v1/metrics)");
      const m = readManifest(L.manifestPath)!;
      const keys = Object.keys(m.settings!.otel_keys!);
      assert.ok(keys.includes("OTEL_EXPORTER_OTLP_ENDPOINT") && keys.includes("OTEL_EXPORTER_OTLP_HEADERS"), "complete block owned per-key");
    });

    await check("daemon: foreground start binds the recorded port, heartbeat proves running; stop tears down", async () => {
      const { L } = await scene();
      const orch = await startForegroundUnderLock(L, env());
      try {
        const d = daemonState(L);
        assert.strictEqual(d.state, "running");
        assert.strictEqual((d as any).receiverPort, readReceiverPort(L), "the daemon bind is the recorded port");
      } finally {
        await orch.stop();
      }
      assert.notStrictEqual(daemonState(L).state, "running", "stopped daemon no longer reads as running");
    });

    await check("proof channels: auth-only probes never ingest or advance proof; real OTLP does", async () => {
      const { L } = await scene();
      const orch = await startForegroundUnderLock(L, env());
      try {
        const port = readReceiverPort(L)!;
        const journal = path.join(L.root, "journal", "records.log");
        const journalSizeBefore = fs.existsSync(journal) ? fs.statSync(journal).size : 0;
        // wrong secret → 401 (auth-fail); right secret with unsupported content-type → non-401 (auth-pass)
        assert.strictEqual(await authProbe(port, "WRONG"), 401);
        const probeStatus = await authProbe(port, SECRET);
        assert.notStrictEqual(probeStatus, 401, "auth-pass probe is non-401");
        assert.strictEqual(readTraffic(L).watermark, 0, "probes advanced NO proof");
        const journalAfterProbes = fs.existsSync(journal) ? fs.statSync(journal).size : 0;
        assert.strictEqual(journalAfterProbes, journalSizeBefore, "probes ingested NOTHING");
        // one real OTLP event: ingested + proof advances, bound to this daemon
        assert.strictEqual(await otlpPost(port, SECRET), 200);
        await sleep(50);
        const t = readTraffic(L);
        assert.strictEqual(t.watermark, 1, "real ingest advanced the watermark");
        assert.strictEqual(t.by_fp[fingerprint(SECRET)], 1, "proof is per-slot fingerprint");
        const d = daemonState(L);
        assert.strictEqual(t.daemon_token, (d as any).token, "proof bound to the current daemon token");
        assert.strictEqual(t.receiver_port, port, "proof bound to the bound port");
      } finally {
        await orch.stop();
      }
    });

    await check("rotation, daemon stopped: dual slots + header switched; finalize refuses without a running daemon", async () => {
      const { repo, L } = await scene();
      const r = await rotateStage(L, repo, env());
      assert.strictEqual(r.daemonWasRunning, false);
      assert.strictEqual(readAcceptedSecrets(L).length, 2, "both slots durable");
      const local = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
      const header = local.env.OTEL_EXPORTER_OTLP_HEADERS as string;
      assert.ok(!header.includes(SECRET), "header switched off the old secret");
      const newSecretValue = header.split("=").slice(1).join("=");
      assert.strictEqual(fingerprint(newSecretValue), r.newSlotFingerprint, "the installed header IS the new slot");
      assert.strictEqual(rotationPhase(L, repo), "claude_updated");
      const m = readManifest(L.manifestPath)!;
      assert.ok(m.settings!.otel_keys!.OTEL_EXPORTER_OTLP_HEADERS, "manifest ownership updated transactionally");
      // finalize is proof-gated on a running daemon
      await assert.rejects(() => rotateFinalize(L, repo, env()), /requires a RUNNING daemon/);
      assert.strictEqual(rotationPhase(L, repo), "claude_updated", "journal retained, re-runnable");
    });

    await check("rotation end-to-end with a live daemon: probes verify slots, real traffic proves, revocation verified live", async () => {
      const { repo, L } = await scene();
      // daemon runs with the original single slot
      let orch = await startForegroundUnderLock(L, env());
      let stopped = false;
      const reap = async () => {
        if (!stopped) {
          stopped = true;
          await orch.stop();
        }
      };
      try {
        // Stage — the in-process 'restart' can't spawn a detached child here, so
        // emulate the running-stage sequence exactly: stop, dual-slot start,
        // verify both live, then header switch via the stopped-path stage.
        await reap();
        const r = await rotateStage(L, repo, env()); // daemon not running → file-only + header switch
        stopped = false;
        orch = await startForegroundUnderLock(L, env()); // next start loads both slots
        const port = readReceiverPort(L)!;
        const [oldSecret, newSecret] = readAcceptedSecrets(L);
        assert.strictEqual(fingerprint(newSecret), r.newSlotFingerprint);
        assert.notStrictEqual(await authProbe(port, oldSecret), 401, "old slot live");
        assert.notStrictEqual(await authProbe(port, newSecret), 401, "new slot live");
        // finalize before real new-secret traffic → refused (probes proved nothing)
        await assert.rejects(() => rotateFinalize(L, repo, env()), /no traffic authenticated by the new slot/);
        // one real ingested event with the new secret → finalize passes
        assert.strictEqual(await otlpPost(port, newSecret), 200);
        await sleep(50);
        // rotateFinalize restarts the daemon internally via the detached path,
        // which needs a real launcher; emulate its live-verification half here:
        // run the orchestrator steps directly against the same adapters.
        const { RotationOrchestrator } = await import("../settings/rotation.ts");
        const { makeSettingsAdapter, rotationJournalPath } = await import("../settings/rotation-adapters.ts");
        const receiver = makeReceiverAdapter(L, () => {
          const d = daemonState(L);
          return d.state === "running" ? { token: (d as any).token, receiverPort: (d as any).receiverPort } : null;
        });
        const o = new RotationOrchestrator(rotationJournalPath(L), receiver, makeSettingsAdapter(L, repo), { trustedRoot: L.root });
        o.newProven(); // Real current-daemon-bound proof
        o.oldRevoked(); // durable new-only
        await reap();
        stopped = false;
        orch = await startForegroundUnderLock(L, env()); // restart with the narrowed slot set
        assert.notStrictEqual(await authProbe(port, newSecret), 401, "new slot accepted after revocation");
        assert.strictEqual(await authProbe(port, oldSecret), 401, "old slot REJECTED live (revocation enforced)");
        o.finalize();
        assert.strictEqual(rotationPhase(L, repo), "idle", "rotation authority cleared");
        assert.strictEqual(readAcceptedSecrets(L).length, 1, "sole slot remains");
      } finally {
        await reap();
      }
    });

    await check("stale proof is refused: an old daemon token can never prove the current configuration", async () => {
      const { repo, L } = await scene();
      await rotateStage(L, repo, env()); // stopped-path stage → claude_updated
      const orch = await startForegroundUnderLock(L, env());
      try {
        // craft a traffic file with the right fingerprint but a stale daemon token
        const newFp = readAcceptedSecrets(L).map(fingerprint)[1];
        fs.writeFileSync(path.join(L.stateDir, "traffic.json"), JSON.stringify({ daemon_token: "stale-token", receiver_port: readReceiverPort(L), watermark: 5, by_fp: { [newFp]: 5 } }), { mode: 0o600 });
        await assert.rejects(() => rotateFinalize(L, repo, env()), /no traffic authenticated by the new slot/);
      } finally {
        await orch.stop();
      }
    });

    await check("__daemon child refuses without a valid startup record (single-use handoff)", async () => {
      const { L } = await scene();
      await assert.rejects(() => runDaemonChild(L, "deadbeef", env()), DaemonControlError);
      // a crafted record with a wrong nonce also refuses
      fs.writeFileSync(path.join(L.stateDir, "startup.json"), JSON.stringify({ nonce: "other", port: readReceiverPort(L), slots_fp: "x", delivery_class: "ready" }), { mode: 0o600 });
      await assert.rejects(() => runDaemonChild(L, "deadbeef", env()), /no valid startup record/);
    });

    await check("regression: a fabricated heartbeat without a matching pidfile is never daemon identity", async () => {
      const { L, port } = await scene();
      // live PID, fresh heartbeat, receiver "listening" — but no daemon.pid at all
      fs.writeFileSync(path.join(L.root, "heartbeat.json"), JSON.stringify({ pid: process.pid, token: "ab12", updatedMs: Date.now(), receiverListening: true, receiverPort: port }), { mode: 0o600 });
      assert.strictEqual(daemonState(L).state, "not_running", "heartbeat alone is not identity");
      const { daemonHoldsPort } = await import("../daemon/control.ts");
      assert.strictEqual(daemonHoldsPort(L, port), false, "no port ownership from a fabricated heartbeat");
      // pidfile present but with a different token → still not identity
      fs.writeFileSync(path.join(L.root, "daemon.pid"), JSON.stringify({ pid: process.pid, token: "ffff", startedMs: 1 }), { mode: 0o600 });
      assert.strictEqual(daemonState(L).state, "not_running", "cross-file token mismatch is not identity");
      // matching pidfile + heartbeat → identity holds
      fs.writeFileSync(path.join(L.root, "daemon.pid"), JSON.stringify({ pid: process.pid, token: "ab12", startedMs: 1 }), { mode: 0o600 });
      assert.strictEqual(daemonState(L).state, "running");
    });

    await check("regression: rotation refuses a degraded daemon (live authority, not stopped)", async () => {
      const { repo, L } = await scene();
      fs.writeFileSync(path.join(L.root, "daemon.pid"), JSON.stringify({ pid: process.pid, token: "ab12", startedMs: 1 }), { mode: 0o600 });
      fs.writeFileSync(path.join(L.root, "heartbeat.json"), JSON.stringify({ pid: process.pid, token: "ab12", updatedMs: Date.now(), receiverListening: false, degraded: true, degradedReason: "receiver_bind_failed" }), { mode: 0o600 });
      await assert.rejects(() => rotateStage(L, repo, env()), /degraded .*restart or stop/);
      assert.strictEqual(readAcceptedSecrets(L).length, 1, "no dual-slot staging under a degraded daemon");
      const local = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
      assert.ok((local.env.OTEL_EXPORTER_OTLP_HEADERS as string).includes(SECRET), "header untouched");
    });

    await check("regression: recovery retains authority under a live daemon it cannot verify; finalizes only without one", async () => {
      const { repo, L } = await scene();
      const { recoverRotation } = await import("../lifecycle/rotate.ts");
      const { rotationJournalPath } = await import("../settings/rotation-adapters.ts");
      const { spawn } = await import("node:child_process");
      // stage (stopped path): header on new, both slots durable
      await rotateStage(L, repo, env());
      // a real live "daemon" process (a disposable child) with matching authority files
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      try {
        fs.writeFileSync(path.join(L.root, "daemon.pid"), JSON.stringify({ pid: child.pid, token: "ab12", startedMs: 1 }), { mode: 0o600 });
        fs.writeFileSync(path.join(L.root, "heartbeat.json"), JSON.stringify({ pid: child.pid, token: "ab12", updatedMs: Date.now(), receiverListening: true, receiverPort: readReceiverPort(L) }), { mode: 0o600 });
        // craft current-daemon-bound proof for the new slot so recover() narrows durably
        const newFp = readAcceptedSecrets(L).map(fingerprint)[1];
        fs.writeFileSync(path.join(L.stateDir, "traffic.json"), JSON.stringify({ daemon_token: "ab12", receiver_port: readReceiverPort(L), watermark: 3, by_fp: { [newFp]: 3 } }), { mode: 0o600 });
        // the live daemon cannot be restarted into a proven state in this scene
        // (the launcher is a stub) → recovery must fail closed, authority retained
        await assert.rejects(() => recoverRotation(L, repo, env()));
        assert.ok(fs.existsSync(rotationJournalPath(L)), "rotation authority RETAINED while live verification is impossible");
        assert.strictEqual(readAcceptedSecrets(L).length, 1, "durable state narrowed, but authority survives it");
        // the exact retired credential is preserved in protected state, bound to
        // the rotation attempt — a canary or swapped-in secret can never stand
        // in for it
        const { readRetiredState } = await import("../settings/rotation-adapters.ts");
        const journalAttempt = JSON.parse(fs.readFileSync(rotationJournalPath(L), "utf8")).attempt as string;
        const retired = readRetiredState(L)!;
        assert.strictEqual(retired.secrets.length, 1);
        assert.strictEqual(fingerprint(retired.secrets[0]), fingerprint(SECRET), "the retired state holds the exact revoked secret");
        assert.strictEqual(retired.attempt, journalAttempt, "the retired record is bound to THIS rotation attempt");
        assert.strictEqual((fs.statSync(path.join(L.stateDir, "rotation-retired.json")).mode & 0o777), 0o600, "retired state is protected");
        // a tampered retired record (valid-looking but different secret, same
        // attempt) must be unprovable: fingerprint binding fails closed
        const child2 = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
        try {
          fs.writeFileSync(path.join(L.stateDir, "rotation-retired.json"), JSON.stringify({ attempt: journalAttempt, secrets: ["SWAPPED_IN_UNRELATED_SECRET"] }), { mode: 0o600 });
          fs.writeFileSync(path.join(L.root, "daemon.pid"), JSON.stringify({ pid: child2.pid, token: "cd34", startedMs: 1 }), { mode: 0o600 });
          fs.writeFileSync(path.join(L.root, "heartbeat.json"), JSON.stringify({ pid: child2.pid, token: "cd34", updatedMs: Date.now(), receiverListening: true, receiverPort: readReceiverPort(L) }), { mode: 0o600 });
          await assert.rejects(() => recoverRotation(L, repo, env()), /missing, unbound, or does not match/);
          assert.ok(fs.existsSync(rotationJournalPath(L)), "authority retained against a swapped-in secret");
          // missing record entirely → same fail-closed refusal
          fs.unlinkSync(path.join(L.stateDir, "rotation-retired.json"));
          fs.writeFileSync(path.join(L.root, "heartbeat.json"), JSON.stringify({ pid: child2.pid, token: "cd34", updatedMs: Date.now(), receiverListening: true, receiverPort: readReceiverPort(L) }), { mode: 0o600 });
          await assert.rejects(() => recoverRotation(L, repo, env()), /missing, unbound, or does not match/);
          assert.ok(fs.existsSync(rotationJournalPath(L)), "authority retained when revocation is unprovable");
        } finally {
          await reapNow(child2);
        }
        // restore the correct bound record for the finalize path below
        fs.writeFileSync(path.join(L.stateDir, "rotation-retired.json"), JSON.stringify({ attempt: journalAttempt, secrets: [SECRET] }), { mode: 0o600 });
      } finally {
        await reapNow(child);
      }
      // Terminal order: a scrub failure must retain the journal (clear is last).
      // Make the retired path un-unlinkable (a directory) so the scrub throws.
      const retiredP = path.join(L.stateDir, "rotation-retired.json");
      fs.unlinkSync(retiredP);
      fs.mkdirSync(retiredP);
      await assert.rejects(() => recoverRotation(L, repo, env()), /could not be verifiably removed/);
      assert.ok(fs.existsSync(rotationJournalPath(L)), "journal RETAINED when the scrub fails — cleanup is retryable");
      fs.rmdirSync(retiredP);
      fs.writeFileSync(retiredP, JSON.stringify({ attempt: JSON.parse(fs.readFileSync(rotationJournalPath(L), "utf8")).attempt, secrets: [SECRET] }), { mode: 0o600 });
      // with no live daemon, nothing can diverge: recovery converges — scrub
      // (verified + durable) first, journal cleared last
      assert.strictEqual(await recoverRotation(L, repo, env()), "converged");
      assert.ok(!fs.existsSync(rotationJournalPath(L)), "finalized once no live receiver could diverge");
      assert.strictEqual(readAcceptedSecrets(L).length, 1, "durably narrowed to the surviving slot");
      assert.ok(!fs.existsSync(retiredP), "retired secret scrubbed BEFORE the journal cleared");
    });

    await check("regression: --new-port validates all authority before stopping the daemon", async () => {
      const { installRecorder } = await import("../lifecycle/compose.ts");
      const { isAlive } = await import("../../../gman-hooks/src/runtime/lifecycle.ts");
      const { spawn } = await import("node:child_process");
      const { repo, L } = await scene();
      // a live "daemon" + corrupt slot authority: the repair must refuse without
      // taking the healthy recorder down
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      try {
        fs.writeFileSync(path.join(L.root, "daemon.pid"), JSON.stringify({ pid: child.pid, token: "ab12", startedMs: 1 }), { mode: 0o600 });
        const hb = JSON.stringify({ pid: child.pid, token: "ab12", updatedMs: Date.now(), receiverListening: true, receiverPort: readReceiverPort(L) });
        fs.writeFileSync(path.join(L.root, "heartbeat.json"), hb, { mode: 0o600 });
        fs.writeFileSync(path.join(L.stateDir, "otlp-secret.json"), "{ corrupt", { mode: 0o600 });
        const artifact = path.join(tmp, `np-art-${n++}.js`);
        fs.writeFileSync(artifact, `#!/usr/bin/env node\nif (process.argv[2] === "version") console.log(JSON.stringify({ recorder: "1.0.0" }));\n`, { mode: 0o755 });
        await assert.rejects(() => installRecorder({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, artifactPath: artifact, version: "1.0.0", newPort: true }), /authority is inconsistent/);
        assert.strictEqual(isAlive(child.pid!), true, "the daemon was NOT stopped by a refused repair");
        assert.strictEqual(fs.readFileSync(path.join(L.root, "heartbeat.json"), "utf8"), hb, "heartbeat untouched");
        assert.ok(fs.existsSync(path.join(L.root, "daemon.pid")), "pidfile untouched");
      } finally {
        await reapNow(child);
      }
    });

    await check("regression: corrupt/orphaned enrollment authority fails closed — never a silent rotation", async () => {
      const { installRecorder } = await import("../lifecycle/compose.ts");
      const { readManifest } = await import("../runtime/manifest.ts");
      // enrolled + corrupt slot store → refuse, file untouched, header unchanged
      const { repo, L } = await scene();
      const localPath = path.join(repo, ".claude", "settings.local.json");
      const headerBefore = JSON.parse(fs.readFileSync(localPath, "utf8")).env.OTEL_EXPORTER_OTLP_HEADERS;
      fs.writeFileSync(path.join(L.stateDir, "otlp-secret.json"), "{ corrupt", { mode: 0o600 });
      const artifact = path.join(tmp, `art-${n++}.js`);
      fs.writeFileSync(artifact, `#!/usr/bin/env node\nif (process.argv[2] === "version") console.log(JSON.stringify({ recorder: "0.1.0" }));\n`, { mode: 0o755 });
      await assert.rejects(() => installRecorder({ L, adapter: CLAUDE_CODE_ADAPTER, cwd: repo, artifactPath: artifact, version: "0.1.0" }), /authority is inconsistent/);
      assert.strictEqual(fs.readFileSync(path.join(L.stateDir, "otlp-secret.json"), "utf8"), "{ corrupt", "corrupt slot authority preserved");
      assert.strictEqual(JSON.parse(fs.readFileSync(localPath, "utf8")).env.OTEL_EXPORTER_OTLP_HEADERS, headerBefore, "header NOT rotated");
      assert.ok(readManifest(L.manifestPath)!.settings, "enrollment untouched");
      // Not enrolled + orphaned slot store → also refuse (never silently overwrite)
      const b = await (async () => {
        const base = path.join(tmp, `orph${n++}`);
        const repo2 = makeRepo(base);
        const parent = path.join(base, "home");
        fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
        const L2 = ensureLayout(path.join(parent, ".gman"));
        const s = stage(L2, "v1");
        await installManagedRuntime({ L: L2, version: "1.0.0", stagedDir: s.dir, expectedChecksum: s.sum, selfTest: () => {} });
        return { repo2, L2 };
      })();
      fs.writeFileSync(path.join(b.L2.stateDir, "otlp-secret.json"), JSON.stringify({ header_key: "OTEL_EXPORTER_OTLP_HEADERS", secret: "ORPHANED" }), { mode: 0o600 });
      await assert.rejects(() => installRecorder({ L: b.L2, adapter: CLAUDE_CODE_ADAPTER, cwd: b.repo2, artifactPath: artifact, version: "0.1.0" }), /authority is inconsistent/);
      assert.ok(JSON.parse(fs.readFileSync(path.join(b.L2.stateDir, "otlp-secret.json"), "utf8")).secret === "ORPHANED", "orphaned slot store preserved");
    });

    await check("regression: activation-cleanup failure reaps the child; the record survives as authority", async () => {
      const { completeActivation } = await import("../daemon/control.ts");
      const { spawn } = await import("node:child_process");
      const { L } = await scene();
      fs.writeFileSync(path.join(L.stateDir, "startup.json"), JSON.stringify({ nonce: "abcd", port: 1, slots_fp: "x", delivery_class: "ready" }), { mode: 0o600 });
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      try {
        fs.chmodSync(L.stateDir, 0o500); // unlink of the record will fail
        try {
          await assert.rejects(() => completeActivation(L, child.pid), /could not be consumed[\s\S]*child was stopped[\s\S]*retained as recovery authority/);
        } finally {
          fs.chmodSync(L.stateDir, 0o700);
        }
        const { isAlive } = await import("../../../gman-hooks/src/runtime/lifecycle.ts");
        assert.strictEqual(isAlive(child.pid!), false, "the activated child was REAPED — no live daemon behind a failed command");
        assert.ok(fs.existsSync(path.join(L.stateDir, "startup.json")), "the surviving record is retained recovery authority");
      } finally {
        await reapNow(child);
      }
      // and the success path is durable: consuming the record fsyncs it away
      await completeActivation(L, undefined);
      assert.ok(!fs.existsSync(path.join(L.stateDir, "startup.json")), "record durably consumed");
    });

    await check("regression: header+manifest can never permanently split (manifest-first + recover rerun)", async () => {
      const { repo, L } = await scene();
      const { RotationOrchestrator } = await import("../settings/rotation.ts");
      const { makeSettingsAdapter, rotationJournalPath } = await import("../settings/rotation-adapters.ts");
      const { readManifest } = await import("../runtime/manifest.ts");
      const { headerFingerprintFor } = await import("../settings/secret-placement.ts");
      const receiver = makeReceiverAdapter(L, () => null);
      // claudeUpdated crashes between the manifest write and the header write
      const failing = new RotationOrchestrator(rotationJournalPath(L), receiver, makeSettingsAdapter(L, repo, { __failBeforeHeader: true }), { trustedRoot: L.root });
      failing.begin("NEW_SECRET_FOR_SPLIT_TEST");
      assert.throws(() => failing.claudeUpdated(), /injected failure between the manifest and header/);
      // split state on disk: manifest already describes new, header still old
      const local1 = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
      assert.ok((local1.env.OTEL_EXPORTER_OTLP_HEADERS as string).includes(SECRET), "header still OLD after the crash");
      assert.strictEqual(readManifest(L.manifestPath)!.settings!.header_fingerprint, headerFingerprintFor("NEW_SECRET_FOR_SPLIT_TEST"), "manifest already NEW (the split)");
      // recovery observes the old header → re-runs writeHeader → both converge to new
      const o = new RotationOrchestrator(rotationJournalPath(L), receiver, makeSettingsAdapter(L, repo), { trustedRoot: L.root });
      o.recover();
      const local2 = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
      assert.ok((local2.env.OTEL_EXPORTER_OTLP_HEADERS as string).includes("NEW_SECRET_FOR_SPLIT_TEST"), "header re-converged to NEW");
      assert.strictEqual(readManifest(L.manifestPath)!.settings!.header_fingerprint, headerFingerprintFor("NEW_SECRET_FOR_SPLIT_TEST"), "manifest consistent with the header");
    });

    await check("port allocation basics: allocate returns a bindable port; probeBindable is truthful", async () => {
      const p = await allocateReceiverPort();
      assert.ok(p > 0 && p < 65536);
      assert.strictEqual(await probeBindable(p), true);
      const blocker = net.createServer();
      await new Promise<void>((r) => blocker.listen(p, "127.0.0.1", () => r()));
      try {
        assert.strictEqual(await probeBindable(p), false);
      } finally {
        await new Promise<void>((r) => blocker.close(() => r()));
      }
    });

    console.log(`\ndaemon: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
