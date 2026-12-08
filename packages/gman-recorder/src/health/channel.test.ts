// Health channel behavior: start/transition/cadence posting,
// durable seq use, and the contract's exact failure scoping:
// credential rejections pause both channels; schema 409s pause their own
// channel only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { ensureInstallationIdentity } from "./identity.ts";
import { setDeliveryTarget } from "../delivery/state.ts";
import { readVerdict, type CompatKey } from "./compat.ts";
import { RECORDER_VERSION } from "../cli/version.ts";
import { HealthChannel, journalWritable, readFinalFactsSnapshot, finalSnapshotUsable, FINAL_SNAPSHOT_MAX_AGE_MS, type DaemonFactsSource, type HealthPostFetcher } from "./channel.ts";
import type { AgentAdapter } from "../adapter/registry.ts";

const ORIGIN = "https://gw.example.com";
const KEY = "k".repeat(40);
const adapter = {
  id: "claude-code",
  displayName: "Claude Code",
  observedVersion: "observed-2.1.167",
  activityContract: "gman.activity.v1",
  interfaceVersion: 1,
} as AgentAdapter;

interface Fake {
  L: GmanLayout;
  posts: Array<{ url: string; apiKey: string; body: any }>;
  respond: (n: number) => { status: number; body: string };
  /** When set, the fetcher awaits this before responding (in-flight simulation). */
  gate?: Promise<void>;
  jok: boolean | null;
  finTotal: number;
  /** A fresh channel over the same layout/clock/fetcher — restart simulation. */
  newChannel: () => HealthChannel;
  source: DaemonFactsSource & { paused?: string; workerPause?: string };
  channel: HealthChannel;
  clock: { now: number };
}

function makeFake(tmp: string, name: string): Fake {
  const L = ensureLayout(path.join(tmp, name));
  ensureInstallationIdentity(L);
  setDeliveryTarget(L, { kind: "external", id: ORIGIN });
  const posts: Fake["posts"] = [];
  const fake: any = { L, posts, jok: true, finTotal: 3, respond: () => ({ status: 200, body: JSON.stringify({ status: "accepted", state: "healthy" }) }) };
  const fetcher: HealthPostFetcher = async (url, apiKey, body) => {
    posts.push({ url, apiKey, body: JSON.parse(body) });
    if (fake.gate) await fake.gate;
    return fake.respond(posts.length);
  };
  const source: Fake["source"] = {
    daemonState: () => ({ state: "running" }),
    finality: () => ({ open: 1, late: 0, finalized: { kind: "total" as const, value: fake.finTotal } }),
    queueDepth: () => 2,
    lastAckMs: () => clock.now - 5000,
    workerPausedReason: () => source.paused,
    journalOk: () => fake.jok,
    pauseWorker: (reason: string) => {
      source.workerPause = reason;
    },
  };
  const clock = { now: 1_000_000_000 };
  const env = { GMAN_ENABLE_CLOUD_FORWARDING: "1", GMAN_API_KEY: KEY } as NodeJS.ProcessEnv;
  const mk = () => new HealthChannel({ L, env, adapter, source, fetcher, now: () => clock.now, cadenceMs: 300_000 });
  fake.source = source;
  fake.channel = mk();
  fake.newChannel = mk;
  fake.clock = clock;
  return fake as Fake;
}

const compatKey = (): CompatKey => ({ origin: ORIGIN, recorderVersion: RECORDER_VERSION, own: { activity: "gman.activity.v1", envelope: "0.5.0", health: "gman.health.v1" } });

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

export async function run(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-channel-"));
  try {
    await check("first tick posts a closed-set report with durable seq 1; ack records health-coordinate evidence", async () => {
      const f = makeFake(tmp, "a");
      await f.channel.tick();
      assert.strictEqual(f.posts.length, 1);
      assert.strictEqual(f.posts[0].url, `${ORIGIN}/v1/dev/health`);
      assert.strictEqual(f.posts[0].apiKey, KEY);
      const b = f.posts[0].body;
      assert.strictEqual(b.schema, "gman.health.v1");
      assert.strictEqual(b.seq, 1);
      assert.strictEqual(b.daemon.state, "running");
      assert.strictEqual(b.daemon.heartbeat_age, "lt_1m");
      assert.strictEqual(b.delivery.state, "ready");
      assert.strictEqual(b.delivery.queue_depth_bucket, "1_10");
      assert.strictEqual(b.final, false);
      assert.strictEqual(readVerdict(f.L, compatKey(), "health", f.clock.now).verdict, "compatible");
      assert.deepStrictEqual(f.channel.state(), { state: "posting" });
    });

    await check("unchanged facts inside the cadence window do not repost; the cadence forces one; transitions post immediately", async () => {
      const f = makeFake(tmp, "b");
      await f.channel.tick(); // post 1: health verdict still unknown
      await f.channel.tick(); // post 2: the ack above transitioned compat.health unknown→compatible — a real transition
      assert.strictEqual(f.posts.length, 2);
      assert.strictEqual(f.posts[0].body.compat.health.verdict, "unknown");
      assert.strictEqual(f.posts[1].body.compat.health.verdict, "compatible");
      await f.channel.tick(); // steady state now
      await f.channel.tick();
      assert.strictEqual(f.posts.length, 2, "no repost without change or cadence");
      f.clock.now += 300_000; // cadence elapsed
      await f.channel.tick();
      assert.strictEqual(f.posts.length, 3, "cadence forces a fresh report");
      f.source.paused = "cloud_gate_blocked"; // transition: worker paused
      await f.channel.tick();
      assert.strictEqual(f.posts.length, 4, "a transition posts immediately");
      const b = f.posts[3].body;
      assert.strictEqual(b.delivery.state, "paused");
      assert.strictEqual(b.delivery.code, "cloud_gate_blocked");
      assert.deepStrictEqual(f.posts.map((p) => p.body.seq), [1, 2, 3, 4], "seq strictly monotonic");
    });

    await check("401 pauses both channels (worker pause invoked); no further posts", async () => {
      const f = makeFake(tmp, "c");
      f.respond = () => ({ status: 401, body: "" });
      await f.channel.tick();
      assert.strictEqual(f.posts.length, 1);
      assert.strictEqual(f.source.workerPause, "credential_rejected_401", "the event channel is paused by health-channel credential evidence");
      assert.deepStrictEqual(f.channel.state(), { state: "paused", reason: "credential_rejected_401" });
      await f.channel.tick();
      assert.strictEqual(f.posts.length, 1, "a paused channel never posts");
    });

    await check("409 health_unsupported pauses only the health channel; the event worker is untouched", async () => {
      const f = makeFake(tmp, "d");
      f.respond = () => ({ status: 409, body: JSON.stringify({ error: "incompatible", code: "health_unsupported", supported: ["gman.health.v2"] }) });
      await f.channel.tick();
      assert.strictEqual(f.source.workerPause, undefined, "coordinate-scoped: events keep flowing");
      assert.deepStrictEqual(f.channel.state(), { state: "paused", reason: "incompatible_health_contract" });
      const v = readVerdict(f.L, compatKey(), "health", f.clock.now);
      assert.strictEqual(v.verdict, "incompatible");
      assert.strictEqual(v.code, "health_unsupported");
    });

    await check("the worker's credential pause pauses this channel before any post; its coordinate pauses do not", async () => {
      const f = makeFake(tmp, "e");
      f.source.paused = "credential_rejected_403";
      await f.channel.tick();
      assert.strictEqual(f.posts.length, 0, "no post is attempted with a rejected credential");
      assert.deepStrictEqual(f.channel.state(), { state: "paused", reason: "credential_rejected_403" });
      const g = makeFake(tmp, "f");
      g.source.paused = "incompatible_activity_contract";
      await g.channel.tick();
      assert.strictEqual(g.posts.length, 1, "the health channel keeps reporting through an activity-coordinate pause");
      assert.strictEqual(g.posts[0].body.delivery.state, "incompatible");
      assert.strictEqual(g.posts[0].body.delivery.code, "incompatible_activity_contract");
    });

    await check("graceful-stop final assertion is rule-(c)-consistent and uses the durable seq", async () => {
      const f = makeFake(tmp, "g");
      await f.channel.tick();
      await f.channel.postFinal("stopping");
      assert.strictEqual(f.posts.length, 2);
      const b = f.posts[1].body;
      assert.strictEqual(b.final, "stopping");
      assert.strictEqual(b.daemon.state, "stopping");
      assert.strictEqual(b.seq, 2);
    });

    await check("a persisted health incompatibility survives restart: a fresh channel never posts under the same key", async () => {
      const f = makeFake(tmp, "i");
      const { recordVerdicts } = await import("./compat.ts");
      recordVerdicts(f.L, compatKey(), { health: { verdict: "incompatible", code: "health_unsupported" } }, f.clock.now);
      await f.channel.tick(); // brand-new channel instance, same coordinate key
      assert.strictEqual(f.posts.length, 0, "restart never clears a coordinate incompatibility");
      assert.deepStrictEqual(f.channel.state(), { state: "paused", reason: "incompatible_health_contract" });
      // The pause clears only via a key change (upgrade): under a different
      // recorder_version the cached verdict reads unknown, so a channel whose
      // key changed would post again — proven by the cache tests' key rules.
    });

    await check("capture health is observed, never asserted: unwritable journal → unavailable; no evidence → unknown", async () => {
      const f = makeFake(tmp, "j");
      f.jok = false;
      await f.channel.tick();
      assert.strictEqual(f.posts[0].body.capture.journal, "unavailable", "a live daemon with an unwritable journal never claims ok");
      const g = makeFake(tmp, "k");
      g.jok = null;
      await g.channel.tick();
      assert.strictEqual(g.posts[0].body.capture.journal, "unknown", "no observation is unknown, never ok");
    });

    await check("finalization supersedes startup: an in-flight first post finishes before the final; nothing follows it", async () => {
      const f = makeFake(tmp, "l");
      let release!: () => void;
      f.gate = new Promise<void>((r) => (release = r));
      const startP = f.channel.start(); // first post now pending on the gate
      const finalP = f.channel.postFinal("stopping"); // closes the channel, awaits the in-flight post
      release();
      await Promise.all([startP, finalP]);
      assert.strictEqual(f.posts.length, 2);
      assert.strictEqual(f.posts[0].body.final, false, "the pending regular post completed first");
      assert.strictEqual(f.posts[1].body.final, "stopping", "the final assertion is the LAST report");
      assert.deepStrictEqual(f.posts.map((p) => p.body.seq), [1, 2], "the final carries the higher seq — nothing can supersede it");
      // After finalization: ticks are inert and start()'s timer never installed.
      f.gate = undefined;
      f.clock.now += 10_000_000;
      await f.channel.tick();
      await f.channel.tick();
      assert.strictEqual(f.posts.length, 2, "no report can follow the final sequence");
    });

    await check("finalized_24h is durable time-addressable evidence: survives restart, slides, never a lifetime total", async () => {
      const f = makeFake(tmp, "m");
      f.finTotal = 200; // lifetime total at first-ever observation: no history to claim
      await f.channel.tick();
      assert.strictEqual(f.posts[0].body.finality.finalized_24h_bucket, "0", "a lifetime total is NEVER the 24h bucket");
      f.clock.now += 3_600_000;
      f.finTotal = 207; // 7 finalizations within the observed hour
      await f.channel.tick();
      assert.strictEqual(f.posts[f.posts.length - 1].body.finality.finalized_24h_bucket, "1_10", "growth inside the window is the measurement");
      // Restart: a brand-new channel instance (fresh process) reads the same
      // durable hour buckets — real preceding-24h activity is never re-zeroed.
      const restarted = f.newChannel();
      f.clock.now += 60_000;
      await restarted.tick();
      assert.strictEqual(f.posts[f.posts.length - 1].body.finality.finalized_24h_bucket, "1_10", "restart preserves the trailing-24h evidence");
      f.clock.now += 26 * 3_600_000; // all growth slides out of the trailing 24h
      await restarted.tick();
      assert.strictEqual(f.posts[f.posts.length - 1].body.finality.finalized_24h_bucket, "0", "the window slides — old buckets expire");
      f.finTotal = 2; // shrinking total (journal GC / engine rebuild): re-baselines, attributes nothing
      await restarted.tick();
      assert.strictEqual(f.posts[f.posts.length - 1].body.finality.finalized_24h_bucket, "0");
    });

    await check("corrupt/unsafe window authority is its own state: retained untouched, no report, no fabricated zero", async () => {
      const f = makeFake(tmp, "p");
      await f.channel.tick();
      const before = f.posts.length;
      const wp = path.join(f.L.stateDir, "finalized-window.json");
      const corrupt = JSON.stringify({ version: 1, last_total: 2, buckets: { "12345": 9 } }) + "\n"; // non-hour-aligned key
      fs.writeFileSync(wp, corrupt, { mode: 0o600 });
      f.clock.now += 400_000; // past the cadence — a report would be due
      await f.channel.tick();
      assert.strictEqual(f.posts.length, before, "unavailable evidence: no report, never an exact-zero fabrication");
      assert.strictEqual(fs.readFileSync(wp, "utf8"), corrupt, "the corrupt authority file is RETAINED for review, never overwritten");
      assert.deepStrictEqual(f.channel.state(), { state: "idle", reason: "finalized_window_unsafe" });
      // the operator removes the bad file → absent = fresh evidence, reporting resumes
      fs.unlinkSync(wp);
      f.clock.now += 400_000;
      await f.channel.tick();
      assert.strictEqual(f.posts.length, before + 1, "reporting resumes once the authority is reviewable again");
      assert.deepStrictEqual(f.channel.state(), { state: "posting" });
    });

    await check("growth over a gap longer than the bucket granularity is never claimed inside the window", async () => {
      const f = makeFake(tmp, "q");
      f.finTotal = 100;
      await f.channel.tick(); // baseline persisted; attributes nothing
      f.clock.now += 30 * 3_600_000; // 30h of silence (crash / offline)
      f.finTotal = 190; // 90 finalizations somewhere in that gap — not time-placeable
      await f.channel.tick(); // cadence long since elapsed → a report posts
      assert.strictEqual(f.posts[f.posts.length - 1].body.finality.finalized_24h_bucket, "0", "un-time-placeable growth is never claimed as trailing-24h");
      f.clock.now += 60_000; // normal cadence resumes
      f.finTotal = 195;
      await f.channel.tick();
      assert.strictEqual(f.posts[f.posts.length - 1].body.finality.finalized_24h_bucket, "1_10", "tight-gap growth IS provable and claimed");
    });

    await check("an unpersisted delta is not emitted, and is attributed exactly once after recovery", async () => {
      const { observeFinalizedTotal } = await import("./channel.ts");
      const f = makeFake(tmp, "r");
      const t0 = f.clock.now;
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 100, t0), { state: "ok", finalized24h: 0 }); // baseline persisted
      fs.chmodSync(f.L.stateDir, 0o500); // the window write will fail
      try {
        assert.deepStrictEqual(observeFinalizedTotal(f.L, 107, t0 + 60_000), { state: "ok", finalized24h: 0 }, "an unproven (unpersisted) delta never reaches the emitted count");
      } finally {
        fs.chmodSync(f.L.stateDir, 0o700);
      }
      // recovery ("restart"): the on-disk baseline is unchanged, so the same growth is attributed exactly once
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 107, t0 + 120_000), { state: "ok", finalized24h: 7 });
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 107, t0 + 180_000), { state: "ok", finalized24h: 7 }, "never double-counted");
    });

    await check("delta is attributed to the earliest possible hour: expiry is never later than the truth", async () => {
      const { observeFinalizedTotal } = await import("./channel.ts");
      const f = makeFake(tmp, "s");
      const wp = path.join(f.L.stateDir, "finalized-window.json");
      const H = Math.floor(f.clock.now / 3_600_000) * 3_600_000 + 3_600_000; // a clean hour boundary ("10:00")
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 100, H + 60_000), { state: "ok", finalized24h: 0 }); // baseline at 10:01
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 107, H + 3_600_000), { state: "ok", finalized24h: 7 }); // +7 observed at 11:00
      const file = JSON.parse(fs.readFileSync(wp, "utf8"));
      assert.deepStrictEqual(Object.keys(file.buckets), [String(H)], "stored in the PRIOR observation's hour — the earliest the growth could have occurred");
      // 10:30 the next day (the review scenario): the growth may be >24h old → it must be expired
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 107, H + 24 * 3_600_000 + 30 * 60_000), { state: "ok", finalized24h: 0 }, "never counted past its earliest-possible 24h expiry");
    });

    await check("cross-field integrity: impossible window evidence is rejected and retained byte-identical", async () => {
      const { observeFinalizedTotal } = await import("./channel.ts");
      const f = makeFake(tmp, "t");
      const wp = path.join(f.L.stateDir, "finalized-window.json");
      const H = Math.floor(f.clock.now / 3_600_000) * 3_600_000;
      const cases: Array<[string, unknown]> = [
        ["bucket sum exceeds last_total", { version: 1, last_total: 2, last_observed_at_ms: f.clock.now, buckets: { [String(H)]: 9 } }],
        ["bucket postdates the observation hour", { version: 1, last_total: 100, last_observed_at_ms: f.clock.now, buckets: { [String(H + 7_200_000)]: 5 } }],
        ["non-safe-integer total", { version: 1, last_total: 2 ** 53, last_observed_at_ms: f.clock.now, buckets: {} }],
      ];
      for (const [label, doc] of cases) {
        const raw = JSON.stringify(doc) + "\n";
        fs.writeFileSync(wp, raw, { mode: 0o600 });
        assert.deepStrictEqual(observeFinalizedTotal(f.L, 200, f.clock.now + 60_000), { state: "unavailable" }, label);
        assert.strictEqual(fs.readFileSync(wp, "utf8"), raw, `${label}: impossible evidence retained, never trusted or overwritten`);
      }
    });

    await check("clock regression never rewrites authority backward; observation resumes when the clock recovers", async () => {
      const { observeFinalizedTotal } = await import("./channel.ts");
      const f = makeFake(tmp, "u");
      const wp = path.join(f.L.stateDir, "finalized-window.json");
      const t0 = f.clock.now;
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 50, t0), { state: "ok", finalized24h: 0 });
      const raw = fs.readFileSync(wp, "utf8");
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 55, t0 - 60_000), { state: "unavailable" }, "an earlier clock cannot order observations");
      assert.strictEqual(fs.readFileSync(wp, "utf8"), raw, "authority byte-identical — never rewritten backward");
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 55, t0 + 60_000), { state: "ok", finalized24h: 5 }, "resumes automatically once the clock recovers");
    });

    await check("input gate: non-safe-integer inputs are unusable evidence — nothing written, authority byte-identical", async () => {
      const { observeFinalizedTotal } = await import("./channel.ts");
      const f = makeFake(tmp, "v");
      const wp = path.join(f.L.stateDir, "finalized-window.json");
      const t0 = f.clock.now;
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 50, t0), { state: "ok", finalized24h: 0 });
      const raw = fs.readFileSync(wp, "utf8");
      const badInputs: Array<[number, number]> = [
        [2 ** 53, t0 + 60_000], // not a safe integer
        [-1, t0 + 60_000],
        [50.5, t0 + 60_000],
        [Number.NaN, t0 + 60_000],
        [55, Number.POSITIVE_INFINITY],
        [55, 0],
        [55, -5],
      ];
      for (const [total, now] of badInputs) {
        assert.deepStrictEqual(observeFinalizedTotal(f.L, total, now), { state: "unavailable" }, `${total}@${now}`);
        assert.strictEqual(fs.readFileSync(wp, "utf8"), raw, `${total}@${now}: authority untouched`);
      }
    });

    await check("a shrinking counter resets the lineage without self-corrupting the persisted file", async () => {
      const { observeFinalizedTotal } = await import("./channel.ts");
      const f = makeFake(tmp, "w");
      const t0 = f.clock.now;
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 10, t0), { state: "ok", finalized24h: 0 });
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 17, t0 + 60_000), { state: "ok", finalized24h: 7 });
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 5, t0 + 120_000), { state: "ok", finalized24h: 0 }, "shrink: new lineage, prior attribution discarded");
      // the persisted reset file must satisfy the reader's own invariants:
      assert.deepStrictEqual(observeFinalizedTotal(f.L, 6, t0 + 180_000), { state: "ok", finalized24h: 1 }, "fresh lineage attributes normally — no self-corruption");
    });

    await check("durable final-facts snapshot: persisted at post and graceful stop; malformed/unshaped never trusted", async () => {
      const f = makeFake(tmp, "n");
      await f.channel.tick();
      const snap = readFinalFactsSnapshot(f.L);
      assert.ok(snap, "a successful post persists the observed facts");
      assert.strictEqual(snap!.observed_at_ms, f.clock.now);
      assert.strictEqual(snap!.queue_depth, 2);
      assert.strictEqual(snap!.open, 1);
      assert.strictEqual(snap!.late, 0);
      assert.strictEqual(snap!.finalized_24h, 0);
      f.clock.now += 60_000;
      await f.channel.postFinal("stopping");
      assert.strictEqual(readFinalFactsSnapshot(f.L)!.observed_at_ms, f.clock.now, "graceful stop refreshes the snapshot");
      // malformed / out-of-shape snapshots are no evidence — including an ack
      // that postdates the observation itself.
      const p = path.join(f.L.stateDir, "health-final-facts.json");
      for (const raw of [
        "junk",
        JSON.stringify({ version: 1, observed_at_ms: -5, open: 1, finalized_24h: 0, late: 0, queue_depth: 2 }),
        JSON.stringify({ version: 2 }),
        JSON.stringify({ version: 1, observed_at_ms: 1000, open: 1, finalized_24h: 0, late: 0, queue_depth: 2, last_ack_ms: 2000 }),
      ]) {
        fs.writeFileSync(p, raw + "\n", { mode: 0o600 });
        assert.strictEqual(readFinalFactsSnapshot(f.L), null, raw.slice(0, 40));
      }
      // freshness is bounded both ways: a future-dated snapshot is never fresh.
      const snapOk = { version: 1 as const, observed_at_ms: 1_000_000, open: 0, finalized_24h: 0, late: 0, queue_depth: 0 };
      assert.strictEqual(finalSnapshotUsable(snapOk, 1_000_000 + 60_000), true, "recent past: usable");
      assert.strictEqual(finalSnapshotUsable(snapOk, 1_000_000 + FINAL_SNAPSHOT_MAX_AGE_MS + 1), false, "stale: unusable");
      assert.strictEqual(finalSnapshotUsable(snapOk, 999_999), false, "future-dated: NEVER fresh");
    });

    await check("append probe validates the opened descriptor: a wrong-mode segment is never journal-ok", async () => {
      const f = makeFake(tmp, "o");
      const seg = path.join(f.L.journalDir, "records.log");
      fs.writeFileSync(seg, "", { mode: 0o644 });
      assert.strictEqual(journalWritable(f.L, () => true), false, "0644 segment fails the descriptor guard even with a safe root walk");
      fs.chmodSync(seg, 0o600);
      assert.strictEqual(journalWritable(f.L, () => true), true);
    });

    await check("channel is idle (typed) without an external target or credential — never a fabricated post", async () => {
      const f = makeFake(tmp, "h");
      const noKeyEnv = { GMAN_ENABLE_CLOUD_FORWARDING: "1" } as NodeJS.ProcessEnv;
      const c2 = new HealthChannel({ L: f.L, env: noKeyEnv, adapter, source: f.source, fetcher: async () => ({ status: 200, body: "{}" }), now: () => f.clock.now });
      await c2.tick();
      assert.deepStrictEqual(c2.state(), { state: "idle", reason: "credential_missing" });
    });

    console.log(`health channel: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
