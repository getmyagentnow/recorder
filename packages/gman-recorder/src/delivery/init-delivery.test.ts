// Delivery fixes that make the recorder usable by someone other than its author,
// plus the missing-recorder and viewer paths of `gman init` installs.
//   consent: `gman forwarding enable` (a file) now reaches the ingest gate; before,
//       only the env flag did and the worker paused forever.
//   resume: `gman delivery resume` clears a pause.
//   key a 401/403 pause clears after a different key is enrolled (the recorder
//       now passes credentialId, which the worker's recovery rule needs).
//   missing recorder: a hook still journals, exits 0, records the gap, and asks
//       for a restart at most once per 30s.
//   local mode: `open --json` reads only the local sink and escapes content.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { Readable } from "node:stream";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { dispatch, EXIT, type CliContext, type CliIO } from "../cli/dispatch.ts";
import { defaultRegistry } from "../adapter/registry.ts";
import { resolveRecorderDelivery, capturePaths } from "./bridge.ts";
import { setDeliveryTarget } from "./state.ts";
import { setForwarding } from "../consent/forwarding.ts";
import { login } from "../auth/credentials.ts";
import { credentialIdOf } from "../../../gman-hooks/src/credentials/provider.ts";
import { Orchestrator } from "../../../gman-hooks/src/runtime/orchestrator.ts";
import { DeliveryWorker } from "../../../gman-hooks/src/delivery/queue.ts";
import { DurableOutbox } from "../../../gman-hooks/src/delivery/outbox.ts";
import { autostartMarker } from "../init/init.ts";
import { receiverGapsPath } from "../init/doctor.ts";

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}
const KEY1 = "gman_dev_sk_" + "1".repeat(32);
const KEY2 = "gman_dev_sk_" + "2".repeat(32);
const SID = "8f0c2a7e-1b2c-4d5e-9f60-718293a4b5c6";
const item = (id: string) => ({ event_id: id, session_id: SID, activity: { event_id: id, activity_type: "tool.call" }, source_offsets: [0] });

/** Answers like the gateway: the batch route acks every record with a per-item result. */
const gatewayOk = async (url: string, init: { body: string }) => {
  if (!url.endsWith("/v1/dev/ingest/batch")) return { status: 200 };
  const { events } = JSON.parse(init.body) as { events: Array<{ payload: { event_id: string } }> };
  return { status: 200, body: JSON.stringify({ results: events.map((e, index) => ({ index, event_id: e.payload.event_id, status: "accepted" })) }) };
};

function ctxFor(L: GmanLayout, env: Record<string, string> = {}, io: Partial<CliIO> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = { L, env: env as NodeJS.ProcessEnv, registry: defaultRegistry(), io: { out: (s) => out.push(s), err: (s) => err.push(s), ...io } };
  return { ctx, out, err };
}

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-deliv-"));
  let n = 0;
  const fresh = (): GmanLayout => {
    const p = path.join(tmp, `e${n++}`);
    fs.mkdirSync(p, { mode: 0o700 });
    return ensureLayout(path.join(p, ".gman"));
  };
  try {
    await check("consent from the consent file lets the worker deliver to an external gateway (no env flag)", async () => {
      const L = fresh();
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example" });
      setForwarding(L, true);
      login(L, KEY1);
      const delivery = resolveRecorderDelivery(L, {});
      assert.strictEqual(delivery.status, "ready");
      const posts: string[] = [];
      const fetcher = async (url: string) => {
        posts.push(url);
        return { status: 200, body: JSON.stringify({ results: [{ index: 0, event_id: "e1", status: "accepted" }] }) };
      };
      const orch = new Orchestrator({ paths: capturePaths(L), delivery, fetcher, env: {} });
      orch.capture.outbox.enqueue(item("e1"), 0);
      await orch.worker!.pump(0);
      assert.deepStrictEqual(posts, ["https://gw.example/v1/dev/ingest/batch"]);
      assert.strictEqual(orch.worker!.snapshot().paused, false);
      assert.strictEqual(orch.worker!.snapshot().delivered, 1);
    });

    await check("control: the same external target without consent still never posts (gate intact)", async () => {
      const L = fresh();
      const posts: string[] = [];
      const fetcher = async (url: string) => {
        posts.push(url);
        return { status: 200 };
      };
      const orch = new Orchestrator({ paths: capturePaths(L), delivery: { status: "ready", target: { baseUrl: "https://gw.example", apiKey: KEY1 } }, fetcher, env: {} });
      orch.capture.outbox.enqueue(item("e1"), 0);
      await orch.worker!.pump(0);
      assert.deepStrictEqual(posts, []);
      assert.strictEqual(orch.worker!.snapshot().pausedReason, "cloud_gate_blocked");
    });

    await check("bad key: a 403 pause records the key's id; enrolling a different key clears it on restart", async () => {
      const L = fresh();
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example" });
      setForwarding(L, true);
      login(L, KEY1);
      const d1 = resolveRecorderDelivery(L, {}) as any;
      assert.strictEqual(d1.credentialId, credentialIdOf(KEY1));
      const outbox = new DurableOutbox(path.join(tmp, `ob${n}`));
      const stateFile = path.join(tmp, `ws${n}.json`);
      const env = { GMAN_ENABLE_CLOUD_FORWARDING: "1" };
      const w1 = new DeliveryWorker({ outbox, target: d1.target, fetcher: async () => ({ status: 403 }), rand: () => 0.5, stateFile, credentialId: d1.credentialId, env });
      outbox.enqueue(item("e1"), 0);
      await w1.pump(0);
      assert.strictEqual(w1.snapshot().pausedReason, "credential_rejected_403");
      const same = new DeliveryWorker({ outbox, target: d1.target, fetcher: async () => ({ status: 200 }), rand: () => 0.5, stateFile, credentialId: d1.credentialId, env });
      assert.strictEqual(same.snapshot().paused, true, "same key stays paused");
      login(L, KEY2);
      const d2 = resolveRecorderDelivery(L, {}) as any;
      assert.notStrictEqual(d2.credentialId, d1.credentialId);
      const w2 = new DeliveryWorker({ outbox, target: d2.target, fetcher: gatewayOk, rand: () => 0.5, stateFile, credentialId: d2.credentialId, env });
      assert.strictEqual(w2.snapshot().paused, false, "new key resumes");
      await w2.pump(0);
      assert.strictEqual(w2.pendingCount(), 0);
    });

    await check("`delivery resume` clears a non-credential pause; `delivery status` shows it first", async () => {
      const L = fresh();
      fs.writeFileSync(path.join(L.root, "worker-state.json"), JSON.stringify({ delivered: 3, quarantined: 0, retries: 9, paused: true, pausedReason: "cloud_gate_blocked" }), { mode: 0o600 });
      let t = ctxFor(L);
      assert.strictEqual(await dispatch(["delivery", "status"], t.ctx), EXIT.ERROR);
      assert.ok(t.out.some((l) => /paused \(cloud_gate_blocked\)/.test(l)));
      t = ctxFor(L);
      assert.strictEqual(await dispatch(["delivery", "resume"], t.ctx), EXIT.OK, t.err.join("\n"));
      assert.ok(t.out.some((l) => /delivery resumed \(was paused: cloud_gate_blocked\)/.test(l)));
      const ws = JSON.parse(fs.readFileSync(path.join(L.root, "worker-state.json"), "utf8"));
      assert.strictEqual(ws.paused, false);
      assert.strictEqual(ws.delivered, 3, "counters kept");
    });

    await check("local target routes to the local file sink", () => {
      const L = fresh();
      setDeliveryTarget(L, { kind: "local" });
      const d = resolveRecorderDelivery(L, {}) as any;
      assert.strictEqual(d.status, "ready");
      assert.strictEqual(d.sink, "local-file");
    });

    await check("missing recorder: the hook journals, exits 0, records the gap once per 30s, and asks for a restart", async () => {
      const L = fresh();
      fs.writeFileSync(autostartMarker(L), "1\n", { mode: 0o600 });
      const hook = async (env: Record<string, string> = {}) => {
        const t = ctxFor(L, env, { stdinStream: Readable.from([Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", tool_name: "Bash", tool_use_id: "t1" }))]) });
        return dispatch(["hook", "PreToolUse"], t.ctx);
      };
      assert.strictEqual(await hook(), EXIT.OK);
      assert.ok(fs.statSync(capturePaths(L).journal).size > 0, "record journaled with no daemon running");
      const gaps = () => fs.readFileSync(receiverGapsPath(L), "utf8").split("\n").filter(Boolean).length;
      assert.strictEqual(gaps(), 1);
      assert.ok(fs.existsSync(path.join(L.stateDir, "autostart-attempt")), "restart requested");
      assert.strictEqual(await hook(), EXIT.OK);
      assert.strictEqual(gaps(), 1, "rate-limited: no second attempt within 30s");
      const L2 = fresh();
      fs.writeFileSync(autostartMarker(L2), "1\n", { mode: 0o600 });
      const t = ctxFor(L2, { GMAN_NO_AUTOSTART: "1" }, { stdinStream: Readable.from([Buffer.from("{}")]) });
      assert.strictEqual(await dispatch(["hook", "SessionStart"], t.ctx), EXIT.OK);
      assert.ok(!fs.existsSync(path.join(L2.stateDir, "autostart-attempt")), "GMAN_NO_AUTOSTART=1 disables it");
    });

    await check("a hook on a machine without init never starts anything", async () => {
      const L = fresh();
      const t = ctxFor(L, {}, { stdinStream: Readable.from([Buffer.from("{}")]) });
      assert.strictEqual(await dispatch(["hook", "SessionStart"], t.ctx), EXIT.OK);
      assert.ok(!fs.existsSync(path.join(L.stateDir, "autostart-attempt")));
    });

    await check("open --json summarizes the newest local session; the HTML escapes recorded strings", async () => {
      const L = fresh();
      const dir = path.join(L.root, "sessions");
      fs.mkdirSync(dir, { mode: 0o700 });
      const acts = [
        { event_id: "a", activity_type: "session.start", execution_status: "not_applicable", occurred_at: null, observed_at: "2026-12-02T10:00:00.000Z", provenance: { hook: true, otel: false }, source: { source_session_id: "c1" } },
        { event_id: "b", activity_type: "tool.call", execution_status: "failure", observed_at: "2026-12-02T10:00:01.000Z", tool: { name: "Bash", target: "<script>alert(1)</script>", duration_ms: 12 }, provenance: { hook: true, otel: true } },
        { event_id: "c", activity_type: "llm.request", execution_status: "success", occurred_at: "2026-12-02T10:00:02.000Z", llm: { model: "m", input_tokens: 5, cache_read_tokens: 900, cache_creation_tokens: 95, output_tokens: 7, cost_usd: 0.001 }, provenance: { hook: false, otel: true } },
      ];
      fs.writeFileSync(path.join(dir, `${SID}.jsonl`), acts.map((a) => JSON.stringify({ event_id: a.event_id, session_id: SID, activity: a })).join("\n") + "\n", { mode: 0o600 });
      const t = ctxFor(L);
      assert.strictEqual(await dispatch(["open", "--json", "--no-open"], t.ctx), EXIT.OK, t.err.join("\n"));
      const s = JSON.parse(t.out[0]);
      assert.strictEqual(s.session_id, SID);
      assert.strictEqual(s.tool_failures, 1);
      assert.strictEqual(s.joined_tool_calls, 1);
      assert.strictEqual(s.llm_requests, 1);
      assert.strictEqual(s.output_tokens, 7);
      // Cache tokens are most of what the model reads; leaving them out under-reported input ~9000x.
      assert.strictEqual(s.input_tokens, 5);
      assert.strictEqual(s.cache_read_tokens, 900);
      assert.strictEqual(s.cache_creation_tokens, 95);
      assert.strictEqual(s.total_input_tokens, 1000);
      const html = fs.readFileSync(s.html, "utf8");
      assert.ok(html.includes("1000/7"), "the tokens stat shows total input, not uncached input");
      assert.ok(html.includes("1000 (900 cached) in / 7 out"), "the model-call row shows total input with the cached share");
      assert.ok(html.includes(">90%<"), "cached share of input");
      assert.ok(!html.includes("<script>alert(1)</script>") && html.includes("&lt;script&gt;"), "escaped");
      assert.ok(!/https?:\/\//.test(html.replace(/xmlns="[^"]*"/g, "")), "no external assets");
      assert.strictEqual(fs.statSync(s.html).mode & 0o777, 0o600);
    });

    await check("open with nothing recorded fails with a hint, not a stack trace", async () => {
      const L = fresh();
      const t = ctxFor(L);
      assert.strictEqual(await dispatch(["open", "--no-open"], t.ctx), EXIT.ERROR);
      assert.ok(t.err.some((l) => /no sessions recorded yet/.test(l)));
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\ninit delivery: ${passed} checks passed`);
};
