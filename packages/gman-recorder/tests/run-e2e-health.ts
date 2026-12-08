// End-to-end acceptance: Real recorder health modules against the
// Real gateway stack (docker postgres + postgrest + the real Express routes),
// with truthfulness asserted server-side in dev.source_health.
//
// Real throughout: the managed GMAN_HOME layout, installation identity + seq
// files, the compat verdict cache, the HealthChannel (transitions, failure
// scoping, finals), the probe over real HTTP, the real DeliveryWorker for the
// activity-coordinate scenario, the gateway's validation + CAS + derived
// state + query-time classifier, and psql row assertions.
//
// Disclosed seams (exactly two):
//  1. Origin rewrite: the channel's injectable fetcher rewrites the request
//     Origin to the local harness URL — a loopback http gateway cannot be a
//     configured external https target by design (cloud gate), and that gate
//     is not weakened for tests. Method, path, headers, and body pass
//     through byte-identical.
//  2. Composition of the worker→channel pause signal: in the activity
//     scenario the pause reason is read from the real worker's snapshot
//     after its real typed-409 handling; in the envelope and rollout
//     scenarios the reason is assigned directly — the worker's own
//     classification of those responses is proven by the hooks unit suite
//     (test/coordinate-scope.test.ts). The health-coordinate scenario is
//     likewise composed: the gateway's typed 409 is real, and the channel's
//     reaction to that 409 (verdict + durable pause) is proven by the
//     recorder channel suite; here the same durable state is seeded and the
//     hydration + event-continuation are verified end-to-end.
//
// Run: npm --prefix packages/gman-recorder run test:e2e-health  (needs docker)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import type { Harness } from "../../../services/gateway/tests/integration/harness.ts";
import { ensureLayout, type GmanLayout } from "../src/runtime/paths.ts";
import { ensureInstallationIdentity, readInstallationId, beginIdentityPurge, completeIdentityPurge, recoverIdentityPair } from "../src/health/identity.ts";
import { setDeliveryTarget } from "../src/delivery/state.ts";
import { probeGateway, recordVerdicts, type CompatKey } from "../src/health/compat.ts";
import { HealthChannel, journalWritable, type DaemonFactsSource, type HealthPostFetcher } from "../src/health/channel.ts";
import { ENVELOPE_VERSION_SPOKEN, HEALTH_SCHEMA } from "../src/health/report.ts";
import { RECORDER_VERSION } from "../src/cli/version.ts";

// The gateway stack these tests run against lives in services/gateway of the main repository. Where it
// isn't checked out (the public recorder repository), main() says so and returns instead of failing on an import.
const GATEWAY = path.resolve(import.meta.dirname, "../../../services/gateway");
const GATEWAY_TESTS = path.join(GATEWAY, "tests/integration");
let setup: any, scalar: any, DurableOutbox: any, DeliveryWorker: any, nodeFetcher: any, deliveryItem: any, deriveCanonical: any, newV4: any;
import { postEnvelope } from "../../gman-hooks/src/delivery/ingest-client.ts";
import type { AgentAdapter } from "../src/adapter/registry.ts";

const PLACEHOLDER_ORIGIN = "https://gw.example.com"; // the configured external target identity
const adapter = {
  id: "claude-code",
  displayName: "Claude Code",
  observedVersion: "observed-2.1.167",
  activityContract: "gman.activity.v1",
  interfaceVersion: 1,
} as AgentAdapter;
const compatKey: CompatKey = {
  origin: PLACEHOLDER_ORIGIN,
  recorderVersion: RECORDER_VERSION,
  own: { activity: adapter.activityContract, envelope: ENVELOPE_VERSION_SPOKEN, health: HEALTH_SCHEMA },
};

let passed = 0;
async function test(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

interface Rig {
  L: GmanLayout;
  channel: HealthChannel;
  source: DaemonFactsSource & { paused?: string; workerPause?: string };
}

/** A recorder rig over a real managed home; only the wire origin is rewritten. */
function makeRig(tmp: string, name: string, h: Harness, rawKey: string): Rig {
  const L = ensureLayout(path.join(tmp, name));
  ensureInstallationIdentity(L);
  setDeliveryTarget(L, { kind: "external", id: PLACEHOLDER_ORIGIN });
  fs.writeFileSync(path.join(L.journalDir, "records.log"), "", { mode: 0o600 }); // fresh capture evidence
  const fetcher: HealthPostFetcher = async (url, apiKey, body, timeoutMs) => {
    // Disclosed seam: origin → local harness; everything else byte-identical.
    const real = url.replace(PLACEHOLDER_ORIGIN, h.baseUrl);
    const res = await fetch(real, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: await res.text() };
  };
  const source: Rig["source"] = {
    daemonState: () => ({ state: "running" }),
    finality: () => ({ open: 0, late: 0, finalized: { kind: "total" as const, value: 0 } }),
    queueDepth: () => 0,
    lastAckMs: () => undefined,
    workerPausedReason: () => source.paused,
    pauseWorker: (reason: string) => {
      source.workerPause = reason;
    },
    journalOk: () => journalWritable(L, () => true), // Real append-probe observation on the real layout
  };
  const env = { GMAN_ENABLE_CLOUD_FORWARDING: "1", GMAN_API_KEY: rawKey } as NodeJS.ProcessEnv;
  return { L, channel: new HealthChannel({ L, env, adapter, source, fetcher }), source };
}

async function main(): Promise<void> {
  if (!fs.existsSync(GATEWAY)) {
    console.log("skipped: the end-to-end health test needs the GMAN gateway test stack (services/gateway), which isn't in this checkout");
    return;
  }
  ({ setup, scalar } = await import(path.join(GATEWAY_TESTS, "harness.ts")));
  ({ DurableOutbox, DeliveryWorker, nodeFetcher, deliveryItem, deriveCanonical, newV4 } = await import(path.join(GATEWAY_TESTS, "canonical.ts")));
  process.env.GMAN_SOURCE_HEALTH = "1";
  process.env.GMAN_AGENT_ACTIVITY_INGEST = "1"; // the event channel is live: coordinate scoping is proven with BOTH channels operational
  const h = await setup({ extraMigrations: [path.resolve(import.meta.dirname, "../../../supabase/migrations/20260818000001_source_health.sql")] });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-e2e-"));
  const tenant = h.seedTenant("e2e-health");
  const key = h.seedKey(tenant);

  const rowFor = (L: GmanLayout, col: string) => {
    const id = readInstallationId(L);
    if (id.state !== "valid") throw new Error("no identity");
    return scalar(`SELECT ${col} FROM dev.source_health WHERE tenant_id='${tenant}' AND installation_id='${id.installationId}';`);
  };

  try {
    await test("live probe negotiates real per-coordinate verdicts over HTTP", async () => {
      const out = await probeGateway(h.baseUrl, key.rawKey, compatKey.own); // Real GET /v1/dev/ingest/probe
      assert.ok(out.ok, JSON.stringify(out));
      if (out.ok) {
        assert.strictEqual(out.verdicts.activity.verdict, "compatible");
        assert.strictEqual(out.verdicts.envelope.verdict, "compatible");
        assert.strictEqual(out.verdicts.health.verdict, "compatible");
      }
    });

    const rig = makeRig(tmp, "site-a", h, key.rawKey);
    recordVerdicts(rig.L, compatKey, { activity: { verdict: "compatible" }, envelope: { verdict: "compatible" }, health: { verdict: "compatible" } }, Date.now());

    await test("a real report lands as a server-derived healthy row under the composite key", async () => {
      await rig.channel.tick();
      assert.strictEqual(rowFor(rig.L, "derived_state"), "healthy", "running daemon + ok journal + fresh capture + ready delivery + compatible verdicts");
      assert.strictEqual(rowFor(rig.L, "seq"), "1");
      assert.strictEqual(rowFor(rig.L, "report->'capture'->>'journal'"), "ok", "REAL append-probe evidence, not an assertion");
    });

    await test("rollout truthfulness: capability off → retryable 503, channel not paused, resumes when on", async () => {
      process.env.GMAN_SOURCE_HEALTH = "";
      rig.source.paused = "cloud_gate_blocked"; // force a transition so a post is due
      await rig.channel.tick(); // real 503 from the gate
      assert.strictEqual(rowFor(rig.L, "derived_state"), "healthy", "the 503 stored nothing");
      process.env.GMAN_SOURCE_HEALTH = "1";
      await rig.channel.tick(); // retried: same report now accepted
      assert.strictEqual(rowFor(rig.L, "report->'delivery'->>'code'"), "cloud_gate_blocked");
      assert.strictEqual(rowFor(rig.L, "derived_state"), "unknown", "paused delivery is not healthy");
      rig.source.paused = undefined;
      await rig.channel.tick();
      assert.strictEqual(rowFor(rig.L, "derived_state"), "healthy");
    });

    await test("envelope-coordinate mismatch: real typed 409 pauses events only; health keeps reporting", async () => {
      const res = await postEnvelope(
        { baseUrl: h.baseUrl, apiKey: key.rawKey },
        // an advertised-but-unsupported envelope version — the coordinate check
        // sits in front of the capability gate, so the rejection is typed.
        { session_id: "e2e-session", payload_type: "AGENT_ACTIVITY", payload: { schema_version: "gman.activity.v1", event_id: "a".repeat(32) }, schema_version: "0.9.9" } as never,
        // real node fetcher over the loopback target (no cloud gate for loopback)
        (await import("../../gman-hooks/src/delivery/ingest-client.ts")).nodeFetcher
      );
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.code, "envelope_unsupported", "the gateway's typed coordinate rejection");
      rig.source.paused = "incompatible_envelope"; // what the worker does with that response (unit-proven in hooks)
      await rig.channel.tick();
      assert.strictEqual(rowFor(rig.L, "report->'delivery'->>'state'"), "incompatible", "health channel still reports THROUGH the event-channel pause");
    });

    await test("activity-coordinate mismatch via the real worker: typed 409 pauses events; health keeps reporting", async () => {
      // The real DeliveryWorker posts a well-formed envelope whose activity
      // contract the gateway does not support, over the real network path.
      const dir = fs.mkdtempSync(path.join(tmp, "outbox-"));
      const activity = deriveCanonical({ mutate: undefined });
      activity.schema_version = "gman.activity.v2"; // unsupported contract, everything else valid
      const outbox = new DurableOutbox(dir);
      assert.strictEqual(outbox.enqueue(deliveryItem(activity, newV4()), 1000), true);
      const worker = new DeliveryWorker({ outbox, target: { baseUrl: h.baseUrl, apiKey: key.rawKey }, fetcher: nodeFetcher, rand: () => 0.5, stateFile: path.join(dir, "worker-state.json"), env: process.env });
      await worker.pump(2000);
      const snap = worker.snapshot();
      assert.strictEqual(snap.paused, true, "the REAL worker paused on the gateway's typed rejection");
      assert.strictEqual(snap.pausedReason, "incompatible_activity_contract", "real response handling, coordinate-scoped reason");
      // The health channel reads the real worker's pause and keeps reporting.
      rig.source.paused = snap.pausedReason;
      await rig.channel.tick();
      assert.strictEqual(rowFor(rig.L, "report->'delivery'->>'state'"), "incompatible", "health reports THROUGH the activity-coordinate pause");
      assert.strictEqual(rowFor(rig.L, "report->'delivery'->>'code'"), "incompatible_activity_contract");
    });

    await test("health-coordinate mismatch: real typed 409; the event channel keeps delivering (real worker → stored event)", async () => {
      // 1. The gateway's real typed rejection of an unsupported health schema.
      const res = await fetch(`${h.baseUrl}/v1/dev/health`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key.rawKey}` },
        body: JSON.stringify({ schema: "gman.health.v2", installation_id: newV4(), seq: 1 }),
      });
      const body: any = await res.json();
      assert.strictEqual(res.status, 409);
      assert.strictEqual(body.code, "health_unsupported");
      assert.deepStrictEqual(body.supported, ["gman.health.v1"]);
      // 2. The channel's reaction to that 409 (incompatible verdict + durable
      //    pause) is unit-proven; seed the same durable state on a separate
      //    home and prove hydration blocks health posting.
      const rigH = makeRig(tmp, "site-h", h, key.rawKey);
      recordVerdicts(rigH.L, compatKey, { health: { verdict: "incompatible", code: "health_unsupported" } }, Date.now());
      await rigH.channel.tick();
      assert.deepStrictEqual(rigH.channel.state(), { state: "paused", reason: "incompatible_health_contract" });
      const idH = readInstallationId(rigH.L);
      assert.strictEqual(scalar(`SELECT count(*) FROM dev.source_health WHERE tenant_id='${tenant}' AND installation_id='${(idH as any).installationId}';`), "0", "no health report was posted");
      // 3. Events continue: the real worker delivers a valid activity and the
      //    gateway stores the event row — the pause is health-channel-scoped.
      const dir = fs.mkdtempSync(path.join(tmp, "outbox2-"));
      const good = deriveCanonical({});
      const outbox = new DurableOutbox(dir);
      assert.strictEqual(outbox.enqueue(deliveryItem(good, newV4()), 1000), true);
      const worker = new DeliveryWorker({ outbox, target: { baseUrl: h.baseUrl, apiKey: key.rawKey }, fetcher: nodeFetcher, rand: () => 0.5, stateFile: path.join(dir, "worker-state.json"), env: process.env });
      await worker.pump(2000);
      assert.strictEqual(outbox.counts().acked, 1, "the event channel delivered through the health-coordinate incompatibility");
      assert.strictEqual(scalar(`SELECT count(*) FROM dev.dev_events WHERE tenant_id='${tenant}' AND payload->>'event_id'='${good.event_id}';`), "1", "the event row is stored server-side");
    });

    await test("graceful stop: the final assertion becomes confirmed_down and supersedes nothing afterwards", async () => {
      rig.source.paused = undefined;
      await rig.channel.postFinal("stopping");
      assert.strictEqual(rowFor(rig.L, "derived_state"), "confirmed_down");
      assert.strictEqual(rowFor(rig.L, "report->>'final'"), "stopping");
      await rig.channel.tick(); // closed channel: provably nothing follows the final
      assert.strictEqual(rowFor(rig.L, "report->>'final'"), "stopping");
    });

    const silent = makeRig(tmp, "site-b", h, key.rawKey);
    recordVerdicts(silent.L, compatKey, { activity: { verdict: "compatible" }, envelope: { verdict: "compatible" }, health: { verdict: "compatible" } }, Date.now());

    await test("silence beyond 3× cadence reads NOT_REPORTING via the production classifier — never confirmed_down", async () => {
      await silent.channel.tick();
      const idB = (readInstallationId(silent.L) as any).installationId as string;
      const classify = (inst: string) => scalar(`SELECT rollup_state FROM dev.classify_source_health('${tenant}'::uuid, '${inst}'::uuid);`);
      assert.strictEqual(classify(idB), "healthy", "fresh report classifies as its derived state");
      // The source now goes silent: age the report server-side beyond 3× the
      // 5-minute cadence and read through the production rollup path.
      h.psql(`UPDATE dev.source_health SET received_at = now() - interval '16 minutes' WHERE tenant_id='${tenant}' AND installation_id='${idB}';`);
      assert.strictEqual(classify(idB), "not_reporting", "stale silence is not_reporting");
      assert.notStrictEqual(classify(idB), "confirmed_down", "silence NEVER becomes down");
      assert.strictEqual(rowFor(silent.L, "derived_state"), "healthy", "the stored derived state is untouched — staleness is query-time only");
      // A final assertion persists through staleness: site-a is confirmed_down
      // from its graceful stop; aged far beyond the window it still reads down.
      const idA = (readInstallationId(rig.L) as any).installationId as string;
      h.psql(`UPDATE dev.source_health SET received_at = now() - interval '3 days' WHERE tenant_id='${tenant}' AND installation_id='${idA}';`);
      assert.strictEqual(classify(idA), "confirmed_down", "a final assertion holds until superseded, staleness notwithstanding");
      // The cadence contract is bounded: out-of-range values are typed errors,
      // never a silently-normalized rollup.
      const { psqlAllowFail } = await import("../../../services/gateway/tests/integration/harness.ts");
      for (const bad of [0, -5, 1000000]) {
        const out = psqlAllowFail(`SELECT rollup_state FROM dev.classify_source_health('${tenant}'::uuid, '${idB}'::uuid, ${bad});`);
        assert.match(out, /cadence_out_of_range/, `cadence ${bad} must be refused`);
      }
    });

    await test("reinstall: same identity, seq continuity — the next report is accepted, never stale", async () => {
      const before = readInstallationId(silent.L);
      const again = ensureInstallationIdentity(silent.L);
      assert.ok(before.state === "valid" && again.installationId === before.installationId, "reinstall preserves the identity");
      assert.strictEqual(again.minted, false);
      const rig2 = makeRig(tmp, "site-b", h, key.rawKey); // fresh channel, same home ("restarted recorder")
      recordVerdicts(rig2.L, compatKey, { activity: { verdict: "compatible" }, envelope: { verdict: "compatible" }, health: { verdict: "compatible" } }, Date.now());
      rig2.source.paused = "cloud_gate_blocked"; // shape differs from the pre-reinstall report → post due
      await rig2.channel.tick();
      assert.strictEqual(rowFor(rig2.L, "derived_state"), "unknown", "accepted (seq advanced) — not acknowledged-stale");
      assert.ok(Number(rowFor(rig2.L, "seq")) >= 2, `seq continued (got ${rowFor(rig2.L, "seq")})`);
    });

    await test("purge + reinstall: a new identity, a new server row; the old row remains the old installation's record", async () => {
      const oldId = (readInstallationId(silent.L) as any).installationId as string;
      recoverIdentityPair(silent.L);
      beginIdentityPurge(silent.L);
      fs.unlinkSync(silent.L.installationSeqPath);
      fs.unlinkSync(silent.L.installationIdPath);
      completeIdentityPurge(silent.L);
      const fresh = ensureInstallationIdentity(silent.L);
      assert.ok(fresh.minted && fresh.installationId !== oldId, "purge mints a NEW identity");
      const rig3 = makeRig(tmp, "site-b", h, key.rawKey);
      recordVerdicts(rig3.L, compatKey, { activity: { verdict: "compatible" }, envelope: { verdict: "compatible" }, health: { verdict: "compatible" } }, Date.now());
      await rig3.channel.tick();
      assert.strictEqual(rowFor(rig3.L, "seq"), "1", "fresh seq lineage for the fresh identity");
      const rows = scalar(`SELECT count(*) FROM dev.source_health WHERE tenant_id='${tenant}';`);
      assert.ok(Number(rows) >= 3, `old installations' rows persist (${rows} rows)`);
    });

    await test("key revocation: a real 403 (revoked key) pauses both channels; nothing further is stored", async () => {
      const rigR = makeRig(tmp, "site-c", h, key.rawKey);
      recordVerdicts(rigR.L, compatKey, { activity: { verdict: "compatible" }, envelope: { verdict: "compatible" }, health: { verdict: "compatible" } }, Date.now());
      await rigR.channel.tick();
      const seqBefore = rowFor(rigR.L, "seq");
      h.psql(`UPDATE dev.api_keys SET revoked_at = now() WHERE key_hash='${key.keyHash}';`);
      rigR.source.paused = "cloud_gate_blocked"; // transition → post attempt
      await rigR.channel.tick(); // real 403 (revoked) from the gateway
      assert.deepStrictEqual(rigR.channel.state(), { state: "paused", reason: "credential_rejected_403" });
      assert.strictEqual(rigR.source.workerPause, "credential_rejected_403", "the event channel is paused by the same credential evidence");
      assert.strictEqual(rowFor(rigR.L, "seq"), seqBefore, "the rejected report stored nothing");
      await rigR.channel.tick();
      assert.strictEqual(rowFor(rigR.L, "seq"), seqBefore, "a paused channel never posts again");
    });

    console.log(`\ne2e health acceptance: ${passed} tests passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    await h.teardown();
  }
}

main().catch((e) => {
  console.error("E2E HEALTH ACCEPTANCE FAILED:", e);
  process.exit(1);
});
