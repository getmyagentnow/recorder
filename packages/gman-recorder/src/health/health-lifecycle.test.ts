// Installation identity/seq lifecycle, purge boundary, closed-set
// report builder, and the compat verdict cache.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { ensureLayout } from "../runtime/paths.ts";
import { purgeBoundary, removalBoundary, type Manifest } from "../runtime/manifest.ts";
import { ensureInstallationIdentity, readInstallationId, allocateSeq, recoverIdentityPair, identityJournalPath, IdentityError } from "./identity.ts";
import { ageBucket, countBucket, buildHealthReport, type HealthFacts } from "./report.ts";
import { readVerdict, recordVerdicts, probeGateway, type CompatKey } from "./compat.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-health-"));
const L = ensureLayout(path.join(tmp, ".gman"));

try {
  // ---- identity + seq lifecycle -------------------------------------------
  check("mint is idempotent: reinstall keeps the same identity and seq continuity", () => {
    const first = ensureInstallationIdentity(L);
    assert.ok(first.minted);
    assert.match(first.installationId, /^[0-9a-f-]{36}$/);
    const again = ensureInstallationIdentity(L);
    assert.strictEqual(again.minted, false);
    assert.strictEqual(again.installationId, first.installationId);
  });

  check("seq allocation is durable-before-use and strictly monotonic; a crash is a gap, never a reuse", () => {
    const a = allocateSeq(L);
    const b = allocateSeq(L);
    assert.strictEqual(a, 1);
    assert.strictEqual(b, 2);
    // The file already holds the successor of the last allocation: a crash
    // right now loses nothing — the next allocation skips ahead (legal gap).
    assert.strictEqual(fs.readFileSync(L.installationSeqPath, "utf8").trim(), "3");
    assert.strictEqual(allocateSeq(L), 3);
  });

  check("half-present identity authority refuses fail-closed (never silently regenerated)", () => {
    const sub = ensureLayout(path.join(tmp, ".gman-half"));
    ensureInstallationIdentity(sub);
    fs.unlinkSync(sub.installationSeqPath); // id survives, seq gone: drift
    assert.throws(() => ensureInstallationIdentity(sub), IdentityError);
    assert.throws(() => allocateSeq(sub), IdentityError);
  });

  check("corrupt seq is a typed error, not a reset", () => {
    const sub = ensureLayout(path.join(tmp, ".gman-corrupt"));
    ensureInstallationIdentity(sub);
    fs.writeFileSync(sub.installationSeqPath, "not-a-number\n", { mode: 0o600 });
    assert.throws(() => allocateSeq(sub), IdentityError);
  });

  check("ordinary uninstall boundary never contains the identity files; --purge boundary contains both", () => {
    const m: Manifest = { manifest_version: 1, recorder_version: "0.1.0", owned: ["bin", "state", "credentials", "consent"] };
    const removable = removalBoundary(m, L);
    assert.ok(!removable.includes(L.installationIdPath));
    assert.ok(!removable.includes(L.installationSeqPath));
    const purge = purgeBoundary(L);
    assert.ok(purge.includes(L.installationIdPath));
    assert.ok(purge.includes(L.installationSeqPath));
  });

  check("purge + reinstall mints a new identity with a fresh seq", () => {
    const sub = ensureLayout(path.join(tmp, ".gman-purge"));
    const before = ensureInstallationIdentity(sub);
    allocateSeq(sub);
    for (const p of [sub.installationIdPath, sub.installationSeqPath]) fs.unlinkSync(p); // what --purge does via purgeBoundary
    assert.strictEqual(readInstallationId(sub).state, "absent");
    const after = ensureInstallationIdentity(sub);
    assert.ok(after.minted);
    assert.notStrictEqual(after.installationId, before.installationId);
    assert.strictEqual(allocateSeq(sub), 1);
  });

  check("mint interruption at every write boundary converges via the journal — never left half-present", () => {
    // boundary 1: crash right after the journal (no member written yet)
    const s1 = ensureLayout(path.join(tmp, ".gman-j1"));
    const id1 = "11111111-1111-4111-8111-111111111111";
    fs.writeFileSync(identityJournalPath(s1), JSON.stringify({ op: "mint", installation_id: id1 }) + "\n", { mode: 0o600 });
    const r1 = ensureInstallationIdentity(s1);
    assert.strictEqual(r1.installationId, id1, "recovery completes with EXACTLY the journaled id");
    assert.strictEqual(allocateSeq(s1), 1);
    assert.ok(!fs.existsSync(identityJournalPath(s1)), "journal cleared after convergence");
    // boundary 2: crash after journal + seq, before the id write
    const s2 = ensureLayout(path.join(tmp, ".gman-j2"));
    const id2 = "22222222-2222-4222-8222-222222222222";
    fs.writeFileSync(identityJournalPath(s2), JSON.stringify({ op: "mint", installation_id: id2 }) + "\n", { mode: 0o600 });
    fs.writeFileSync(s2.installationSeqPath, "4\n", { mode: 0o600 }); // the interrupted attempt's seq survives
    const r2 = ensureInstallationIdentity(s2);
    assert.strictEqual(r2.installationId, id2);
    assert.strictEqual(allocateSeq(s2), 4, "an existing seq from the interrupted attempt is kept, never reset");
  });

  check("purge interruption converges: recovery removes both members together and clears the journal", () => {
    const s = ensureLayout(path.join(tmp, ".gman-j3"));
    ensureInstallationIdentity(s);
    // crash mid-purge: intent journaled, only the seq member removed so far
    fs.writeFileSync(identityJournalPath(s), JSON.stringify({ op: "purge" }) + "\n", { mode: 0o600 });
    fs.unlinkSync(s.installationSeqPath);
    assert.strictEqual(recoverIdentityPair(s), "recovered_purge");
    assert.ok(!fs.existsSync(s.installationIdPath) && !fs.existsSync(s.installationSeqPath), "the PAIR is gone, not one member");
    assert.ok(!fs.existsSync(identityJournalPath(s)), "journal cleared");
    assert.ok(ensureInstallationIdentity(s).minted, "post-purge install mints fresh");
  });

  check("a present journal reads as typed in-progress for non-lifecycle readers (no racing, no recovery)", () => {
    const s = ensureLayout(path.join(tmp, ".gman-j4"));
    ensureInstallationIdentity(s);
    fs.writeFileSync(identityJournalPath(s), JSON.stringify({ op: "purge" }) + "\n", { mode: 0o600 });
    assert.strictEqual(readInstallationId(s).state, "unsafe_or_corrupt");
    assert.throws(() => allocateSeq(s), IdentityError);
    assert.ok(fs.existsSync(identityJournalPath(s)), "non-lifecycle readers never trigger recovery");
  });

  check("a corrupt identity journal is a typed error, retained for review", () => {
    const s = ensureLayout(path.join(tmp, ".gman-j5"));
    fs.writeFileSync(identityJournalPath(s), "not json", { mode: 0o600 });
    assert.throws(() => ensureInstallationIdentity(s), IdentityError);
    assert.ok(fs.existsSync(identityJournalPath(s)), "corrupt journal retained, never deleted blind");
  });

  // ---- closed-set builder ---------------------------------------------------
  check("buckets are closed and edge-exact; unknowable ages are never fabricated", () => {
    assert.strictEqual(ageBucket(0), "lt_1m");
    assert.strictEqual(ageBucket(59_999), "lt_1m");
    assert.strictEqual(ageBucket(60_000), "lt_10m");
    assert.strictEqual(ageBucket(3_600_000), "lt_1d");
    assert.strictEqual(ageBucket(86_400_000), "ge_1d");
    assert.strictEqual(ageBucket(null), "never");
    assert.strictEqual(countBucket(0), "0");
    assert.strictEqual(countBucket(10), "1_10");
    assert.strictEqual(countBucket(11), "11_100");
    assert.strictEqual(countBucket(101), "over_100");
  });

  check("builder property sweep: every emitted value is in-set and every code sits on a legal state", () => {
    const AGES = new Set(["lt_1m", "lt_10m", "lt_1h", "lt_1d", "ge_1d", "never"]);
    const COUNTS = new Set(["0", "1_10", "11_100", "over_100"]);
    const daemonStates = ["running", "degraded", "stopping", "not_running"] as const;
    const delStates = ["ready", "paused", "incompatible"] as const;
    const verdicts = ["compatible", "incompatible", "unknown"] as const;
    const rawCodes = [undefined, "drain_error:ENOSPC something", "receiver_bind_failed", "made_up_internal_reason", "credential_rejected_401", "incompatible_envelope", "cloud_gate_blocked"];
    let n = 0;
    for (const ds of daemonStates)
      for (const dels of delStates)
        for (const v of verdicts)
          for (const code of rawCodes) {
            const facts: HealthFacts = {
              installationId: "00000000-0000-4000-8000-000000000000",
              seq: 1,
              recorderVersion: "0.1.0",
              adapterId: "claude-code",
              adapterInterface: 1,
              adapterHostVersionObserved: "observed-2.1.167",
              activityContract: "gman.activity.v1",
              envelopeVersion: "0.5.0",
              daemon: { state: ds, code, heartbeatAgeMs: ds === "running" ? 0 : null },
              capture: { journalOk: true, lastCaptureAgeMs: 12345 },
              finality: { open: n % 137, finalized24h: n % 7, late: n % 3 },
              delivery: { mode: n % 2 ? "external" : "local_only", state: dels, code, queueDepth: n % 250, lastAckAgeMs: n % 2 ? null : 500 },
              compat: {
                activity: { verdict: v, code, checkedAgeMs: n % 2 ? null : 1000 },
                envelope: { verdict: v, code, checkedAgeMs: 0 },
                health: { verdict: v, code, checkedAgeMs: 90_000_000 },
              },
              final: (["stopping", false, "uninstalled"] as const)[n % 3],
            };
            const r = buildHealthReport(facts);
            n++;
            // daemon: code only on non-running states, always in-set
            if (r.daemon.code !== undefined) {
              assert.notStrictEqual(r.daemon.state, "running");
              assert.ok(["receiver_bind_failed", "drain_error", "receiver_not_listening", "heartbeat_missing_port", "unknown"].includes(r.daemon.code));
            }
            assert.ok(AGES.has(r.daemon.heartbeat_age) && AGES.has(r.capture.last_capture_age) && AGES.has(r.delivery.last_ack_age));
            assert.ok(COUNTS.has(r.finality.open_bucket) && COUNTS.has(r.finality.finalized_24h_bucket) && COUNTS.has(r.finality.late_bucket) && COUNTS.has(r.delivery.queue_depth_bucket));
            // delivery: code only on paused/incompatible, family-matched
            if (r.delivery.code !== undefined) {
              assert.notStrictEqual(r.delivery.state, "ready");
              const incompat = r.delivery.code.startsWith("incompatible_");
              if (r.delivery.state === "incompatible") assert.ok(incompat || r.delivery.code === "unknown");
              if (r.delivery.state === "paused") assert.ok(!incompat);
            }
            // verdicts: code only on incompatible, coordinate-matched
            for (const [coord, allowed] of [
              ["activity", "activity_contract_unsupported"],
              ["envelope", "envelope_unsupported"],
              ["health", "health_unsupported"],
            ] as const) {
              const w = r.compat[coord];
              assert.ok(AGES.has(w.checked_age));
              if (w.code !== undefined) {
                assert.strictEqual(w.verdict, "incompatible");
                assert.ok(w.code === allowed || w.code === "unknown");
              }
            }
          }
    assert.ok(n >= 250, `swept ${n} combinations`);
  });

  // ---- compat cache ----------------------------------------------------------
  const key: CompatKey = {
    origin: "https://gw.example.com",
    recorderVersion: "0.1.0",
    own: { activity: "gman.activity.v1", envelope: "0.5.0", health: "gman.health.v1" },
  };

  check("verdicts read back only under the full key; any component change invalidates to unknown", () => {
    recordVerdicts(L, key, { activity: { verdict: "compatible" }, health: { verdict: "incompatible", code: "health_unsupported" } }, 1000);
    assert.strictEqual(readVerdict(L, key, "activity", 61_000).verdict, "compatible");
    assert.strictEqual(readVerdict(L, key, "activity", 61_000).checkedAgeMs, 60_000);
    assert.strictEqual(readVerdict(L, key, "health", 2000).code, "health_unsupported");
    assert.strictEqual(readVerdict(L, key, "envelope", 2000).verdict, "unknown"); // never recorded
    assert.strictEqual(readVerdict(L, { ...key, origin: "https://other.example.com" }, "activity", 2000).verdict, "unknown");
    assert.strictEqual(readVerdict(L, { ...key, recorderVersion: "0.2.0" }, "activity", 2000).verdict, "unknown");
    assert.strictEqual(readVerdict(L, { ...key, own: { ...key.own, activity: "gman.activity.v2" } }, "activity", 2000).verdict, "unknown");
  });

  check("recording under a changed key drops every stale verdict (no cross-key carryover)", () => {
    recordVerdicts(L, { ...key, recorderVersion: "0.2.0" }, { envelope: { verdict: "compatible" } }, 3000);
    assert.strictEqual(readVerdict(L, { ...key, recorderVersion: "0.2.0" }, "envelope", 3000).verdict, "compatible");
    assert.strictEqual(readVerdict(L, { ...key, recorderVersion: "0.2.0" }, "activity", 3000).verdict, "unknown"); // old key's verdict gone
    assert.strictEqual(readVerdict(L, key, "activity", 3000).verdict, "unknown");
  });

  check("per-coordinate records are independent: writers never clobber another coordinate's evidence", () => {
    const L2 = ensureLayout(path.join(tmp, ".gman-compat"));
    // doctor --probe writes activity; the daemon later records health — under
    // the same key both survive (each record is complete; no read-modify-write).
    recordVerdicts(L2, key, { activity: { verdict: "compatible" } }, 5000);
    recordVerdicts(L2, key, { health: { verdict: "incompatible", code: "health_unsupported" } }, 6000);
    assert.strictEqual(readVerdict(L2, key, "activity", 7000).verdict, "compatible", "the earlier coordinate's evidence survives the later writer");
    assert.strictEqual(readVerdict(L2, key, "health", 7000).verdict, "incompatible");
  });

  check("malformed, out-of-set, or rule-(d)-violating cache records are never trusted (unknown, not runtime facts)", () => {
    const L3 = ensureLayout(path.join(tmp, ".gman-badcache"));
    const p = path.join(L3.stateDir, "compat-activity.json");
    const base = { version: 1, coordinate: "activity", origin: key.origin, recorder_version: key.recorderVersion, own: key.own.activity, checked_at_ms: 1000 };
    const cases = [
      "not json at all",
      JSON.stringify({ ...base, verdict: "definitely" }), // out-of-set verdict
      JSON.stringify({ ...base, verdict: "incompatible", code: "envelope_unsupported" }), // wrong coordinate's code
      JSON.stringify({ ...base, verdict: "compatible", code: "activity_contract_unsupported" }), // code on a non-incompatible verdict
      JSON.stringify({ ...base, verdict: "compatible", checked_at_ms: "yesterday" }), // non-numeric timestamp
    ];
    for (const raw of cases) {
      fs.writeFileSync(p, raw + "\n", { mode: 0o600 });
      assert.strictEqual(readVerdict(L3, key, "activity", 2000).verdict, "unknown", raw.slice(0, 40));
      assert.strictEqual(readVerdict(L3, key, "activity", 2000).checkedAgeMs, null);
    }
  });

  console.log(`health lifecycle: ${passed} checks passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- probe (async) -----------------------------------------------------------
export async function run(): Promise<void> {
  const own = { activity: "gman.activity.v1", envelope: "0.5.0", health: "gman.health.v1" } as const;
  // Rollout rule: a gateway with no `supported` advertisement is unknown, never incompatible.
  let out = await probeGateway("https://gw.example.com", "k".repeat(40), { ...own }, async () => ({ status: 200, body: JSON.stringify({ gateway: { name: "gman-gateway" } }) }));
  assert.ok(out.ok && out.verdicts.activity.verdict === "unknown" && out.verdicts.health.verdict === "unknown");
  // Advertised support → per-coordinate compatible/incompatible with coordinate-matched codes.
  out = await probeGateway("https://gw.example.com", "k".repeat(40), { ...own }, async () => ({
    status: 200,
    body: JSON.stringify({ supported: { activity: ["gman.activity.v1"], envelope: ["0.6.0"] } }),
  }));
  assert.ok(out.ok);
  if (out.ok) {
    assert.strictEqual(out.verdicts.activity.verdict, "compatible");
    assert.deepStrictEqual(out.verdicts.envelope, { verdict: "incompatible", code: "envelope_unsupported" });
    assert.strictEqual(out.verdicts.health.verdict, "unknown"); // capability not advertised → unknown
  }
  // 401/403 is credential evidence, not coordinate evidence.
  const rej = await probeGateway("https://gw.example.com", "k".repeat(40), { ...own }, async () => ({ status: 401, body: "" }));
  assert.deepStrictEqual(rej, { ok: false, kind: "credential_rejected", status: 401 });
  console.log("  PASS  probe: rollout-unknown, per-coordinate verdicts, credential rejection");
}
