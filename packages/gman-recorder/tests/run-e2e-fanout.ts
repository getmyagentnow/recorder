// Fan-out end to end: one recorded session goes to three sinks at once (local
// files, GMAN cloud, the user's own Postgres) through the real pipeline:
// hook + OTLP records in the journal → finality → outbox → one worker per sink.
//
// Real throughout: the managed GMAN_HOME, `gman sinks add/migrate/list/open`
// through the CLI, the gateway stack (docker postgres + postgrest + Express
// routes, the same harness CI uses), and a separate Postgres container as the
// user's database.
//
// Disclosed seam (one): the gateway sink's fetcher rewrites the request origin
// from the configured external https origin to the local harness URL (a
// loopback http gateway can't be a configured external target by design).
// Method, path, headers and body pass through unchanged.
//
// Proves:
//   1. With the user's Postgres down, cloud and local still get everything;
//      Postgres's share waits in the outbox (pending, not lost) and `sinks list`
//      shows it.
//   2. When Postgres comes back, a restarted recorder drains it; all three sinks
//      hold the same event ids.
//   3. Replaying the whole outbox (outbox deleted, session re-finalized from the
//      journal and re-delivered) adds no rows anywhere.
//   4. Content written during the session (a command, a prompt, a path) reaches
//      no sink; the Postgres password is only in ~/.gman/.env.
//
// Run: DOCKER_CONTEXT=<ctx> npm --prefix packages/gman-recorder run test:e2e-fanout  (needs docker)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import type { Harness } from "../../../services/gateway/tests/integration/harness.ts";
import { ensureLayout, type GmanLayout } from "../src/runtime/paths.ts";
import { dispatch, type CliContext, type CliIO } from "../src/cli/dispatch.ts";
import { defaultRegistry } from "../src/adapter/registry.ts";
import { resolveRecorderDelivery, capturePaths, nodeNamespaceForRoot } from "../src/delivery/bridge.ts";
import { setDeliveryTarget } from "../src/delivery/state.ts";
import { setForwarding } from "../src/consent/forwarding.ts";
import { login } from "../src/auth/credentials.ts";
import { Orchestrator } from "../../gman-hooks/src/runtime/orchestrator.ts";
import { runHook, appendRecord, DEFAULT_LIMITS, nodeFetcher, type Fetcher } from "../../gman-hooks/src/index.ts";
import { connect } from "../../gman-hooks/src/delivery/sinks/postgres-sink.ts";

// The gateway stack these tests run against lives in services/gateway of the main repository. Where it
// isn't checked out (the public recorder repository), main() says so and returns instead of failing on an import.
const GATEWAY = path.resolve(import.meta.dirname, "../../../services/gateway");
const GATEWAY_TESTS = path.join(GATEWAY, "tests/integration");
let setup: any;

const PLACEHOLDER_ORIGIN = "https://gw.example.com";
const USER_PG = "gman-fanout-userpg";
const USER_PG_PORT = 55499;
const USER_PG_PASSWORD = "fanout-pw-6d1e9b";
const USER_PG_URL = `postgres://postgres:${USER_PG_PASSWORD}@127.0.0.1:${USER_PG_PORT}/agents`;
const CLAUDE_SESSION = "7b0c6a1e-2d3f-4a5b-8c9d-0e1f2a3b4c5d";
const CANARIES = ["CANARY-CMD-7f3a", "CANARY-PROMPT-91bd", "CANARY-PATH-22c1", "CANARY-OUT-5e0c"];

const t0 = Date.now();
const stamp = (msg: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] +${((Date.now() - t0) / 1000).toFixed(1)}s ${msg}`);
const docker = (args: string[], allowFail = false) => {
  try {
    return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    if (allowFail) return "";
    throw e;
  }
};

async function waitFor(fn: () => Promise<boolean> | boolean, what: string, tries = 60): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function userPgReady(): Promise<boolean> {
  const sql = connect(USER_PG_URL, { connectTimeoutS: 2 });
  try {
    await sql.unsafe("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {});
  }
}

function ctxFor(L: GmanLayout, io: Partial<CliIO> = {}) {
  const out: string[] = [];
  const ctx: CliContext = { L, env: {} as NodeJS.ProcessEnv, registry: defaultRegistry(), io: { out: (s) => out.push(s), err: (s) => out.push(s), ...io } };
  return { ctx, out };
}

/** The session: real hook payloads through the hook entry, OTLP bodies through the receiver's journal append. */
async function recordSession(L: GmanLayout) {
  const paths = capturePaths(L);
  const ns = nodeNamespaceForRoot(L.root);
  const hook = (obj: unknown) => runHook("hook", Readable.from([Buffer.from(JSON.stringify(obj))]), { journalPath: paths.journal, nodeNs: ns, prefixBytes: DEFAULT_LIMITS.hookPrefixBytes, now: () => Date.now() });
  const otel = (event: string, attrs: Record<string, unknown>) => {
    const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: Object.entries({ "session.id": CLAUDE_SESSION, "event.name": event, ...attrs }).map(([k, v]) => ({ key: k, value: { stringValue: String(v) } })) }] }] }] };
    appendRecord(paths.journal, ns, "otlp-logs", Buffer.from(JSON.stringify(body)), { originalBytes: 0, truncated: false, atMs: Date.now() });
  };
  const cwd = `/home/dev/${CANARIES[2]}`;
  await hook({ session_id: CLAUDE_SESSION, hook_event_name: "SessionStart", source: "startup", cwd });
  otel("user_prompt", { prompt: `please run ${CANARIES[1]}`, prompt_length: "30" });
  otel("api_request", { model: "claude-haiku-4-5", request_id: "req-1", input_tokens: "120", output_tokens: "40", cost_usd: "0.0003", duration_ms: "800" });
  for (const [i, ok] of [[1, true], [2, false], [3, true]] as const) {
    const id = `toolu_${i}`;
    const input = { command: `echo ${CANARIES[0]} ${i}` };
    await hook({ session_id: CLAUDE_SESSION, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: id, tool_input: input, cwd });
    otel("tool_decision", { tool_name: "Bash", tool_use_id: id, decision: "accept", source: "config" });
    otel("tool_result", { tool_name: "Bash", tool_use_id: id, success: String(ok), duration_ms: "12" });
    if (ok) await hook({ session_id: CLAUDE_SESSION, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: id, tool_input: input, tool_response: { stdout: `${CANARIES[3]}` }, cwd });
    else await hook({ session_id: CLAUDE_SESSION, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: id, tool_input: input, error: `failed ${CANARIES[3]}`, cwd });
  }
  otel("api_request", { model: "claude-haiku-4-5", request_id: "req-2", input_tokens: "200", output_tokens: "25", cost_usd: "0.0002", duration_ms: "600" });
  await hook({ session_id: CLAUDE_SESSION, hook_event_name: "SessionEnd", reason: "other" });
}

const localIds = (L: GmanLayout): string[] => {
  const dir = path.join(L.root, "sessions");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).event_id as string))
    .sort();
};

async function main() {
  if (!fs.existsSync(GATEWAY)) {
    console.log("skipped: the fan-out test needs the GMAN gateway test stack (services/gateway), which isn't in this checkout");
    return;
  }
  ({ setup } = await import(path.join(GATEWAY_TESTS, "harness.ts")));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-fanout-"));
  let h: Harness | undefined;
  try {
    stamp("starting the gateway stack (harness) and the user's Postgres");
    h = await setup();
    process.env.GMAN_AGENT_ACTIVITY_INGEST = "1"; // the gateway's activity channel is live, as in the other gateway e2e suites
    const tenant = h.seedTenant("fanout");
    const key = h.seedKey(tenant);
    docker(["rm", "-f", USER_PG], true);
    docker(["run", "-d", "--name", USER_PG, "-e", `POSTGRES_PASSWORD=${USER_PG_PASSWORD}`, "-e", "POSTGRES_DB=agents", "-p", `127.0.0.1:${USER_PG_PORT}:5432`, "postgres:17-alpine"]);
    await waitFor(userPgReady, "user postgres");

    // A recorder home with cloud configured, then two more sinks through the CLI.
    fs.mkdirSync(path.join(tmp, "home"), { mode: 0o700 });
    const L = ensureLayout(path.join(tmp, "home", ".gman"));
    setDeliveryTarget(L, { kind: "external", id: PLACEHOLDER_ORIGIN });
    setForwarding(L, true);
    login(L, key.rawKey);
    const cli: string[] = [];
    const run = async (argv: string[], io: Partial<CliIO> = {}, want = 0) => {
      const c = ctxFor(L, io);
      const rc = await dispatch(argv, c.ctx);
      cli.push(...c.out);
      assert.strictEqual(rc, want, `gman ${argv.join(" ")} → ${rc}\n${c.out.join("\n")}`);
      return c.out.join("\n");
    };
    await run(["sinks", "add", "file", "local"]);
    await run(["sinks", "add", "postgres", "pg", "--url-stdin"], { stdin: USER_PG_URL + "\n", isStdinTTY: false });
    await run(["sinks", "migrate", "pg", "--yes"]);
    stamp(`sinks: ${(await run(["sinks", "list"])).split("\n").filter((l) => /^\S/.test(l)).map((l) => l.split(/\s+/)[0]).join(", ")}`);

    await recordSession(L);
    const fetcher: Fetcher = async (url, init) => {
      const r = await nodeFetcher(url.replace(PLACEHOLDER_ORIGIN, h!.baseUrl), init).catch((e: any) => ({ status: 0, body: String(e?.code ?? e) }));
      if (process.env.FANOUT_DEBUG) console.error("FETCH", url.replace(PLACEHOLDER_ORIGIN, h!.baseUrl), r.status, String(r.body ?? "").slice(0, 200));
      return r;
    };
    const orchestrator = () => new Orchestrator({ paths: capturePaths(L), delivery: resolveRecorderDelivery(L, {}), fetcher, env: {}, rand: () => 0.5, now: () => Date.now() + 10_000 });
    const cloudIds = () => h!.query(`SELECT payload->>'event_id' FROM dev.dev_events WHERE tenant_id='${tenant}' ORDER BY 1;`).map((r) => r[0]);
    const pgIds = async () => {
      const sql = connect(USER_PG_URL);
      try {
        return (await sql.unsafe(`select event_id from gman.activities order by 1`)).map((r: any) => r.event_id as string);
      } finally {
        await sql.end();
      }
    };

    // 1. The user's Postgres is down while the session is delivered.
    docker(["stop", USER_PG]);
    stamp("user postgres stopped; delivering");
    const o1 = orchestrator();
    await o1.drainAll();
    await o1.stop().catch(() => {});
    const counts1 = o1.capture.outbox.sinkCounts();
    const N = localIds(L).length;
    const types = fs.readdirSync(path.join(L.root, "sessions")).flatMap((f) => fs.readFileSync(path.join(L.root, "sessions", f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).activity.activity_type)).sort();
    assert.deepStrictEqual(types, ["llm.request", "llm.request", "prompt.submit", "session.start", "tool.call", "tool.call", "tool.call"], "the whole session was finalized");
    if (cloudIds().length !== N) console.error("worker state:", JSON.stringify({ counts1, workers: o1.workers.map((w) => ({ id: w.sink.id, ...w.snapshot() })) }));
    assert.strictEqual(cloudIds().length, N, "cloud received everything while postgres was down");
    assert.deepStrictEqual(counts1.pg, { pending: N, acked: 0, quarantined: 0, evicted: 0 }, "postgres's share waits in the outbox");
    assert.strictEqual(counts1.cloud.acked, N);
    assert.strictEqual(counts1.local.acked, N);
    const list1 = await run(["sinks", "list"]);
    assert.match(list1, new RegExp(`pg\\s+retrying \\(postgres_unreachable\\) .*\\n\\s+pending ${N}, written 0`), list1);
    stamp(`while down: local ${N}, cloud ${cloudIds().length}, postgres pending ${counts1.pg.pending}`);

    // 2. Postgres comes back; a restarted recorder drains it.
    docker(["start", USER_PG]);
    await waitFor(userPgReady, "user postgres restart");
    const o2 = orchestrator();
    await o2.drainAll();
    await o2.stop().catch(() => {});
    const local = localIds(L);
    const cloud = cloudIds();
    const pg = await pgIds();
    assert.deepStrictEqual(pg, local, "postgres caught up with exactly the same records");
    assert.deepStrictEqual(cloud, local, "cloud holds exactly the same records");
    assert.deepStrictEqual(o2.capture.outbox.sinkCounts().pg, { pending: 0, acked: N, quarantined: 0, evicted: 0 });
    stamp(`after restart: local ${local.length}, cloud ${cloud.length}, postgres ${pg.length}; same ids in all three`);

    // 3. Replay everything: drop the outbox, re-finalize from the journal, re-deliver.
    fs.rmSync(path.join(L.root, "outbox"), { recursive: true, force: true });
    const o3 = orchestrator();
    const re = await o3.drainAll();
    await o3.stop().catch(() => {});
    assert.ok(re.finalized >= N, `replay re-finalized ${re.finalized}`);
    assert.deepStrictEqual(o3.capture.outbox.sinkCounts(), { cloud: { pending: 0, acked: N, quarantined: 0, evicted: 0 }, local: { pending: 0, acked: N, quarantined: 0, evicted: 0 }, pg: { pending: 0, acked: N, quarantined: 0, evicted: 0 } });
    assert.deepStrictEqual([localIds(L).length, cloudIds().length, (await pgIds()).length], [N, N, N], "no duplicates anywhere after a full replay");
    stamp(`full replay: ${re.finalized} re-finalized and re-delivered; still ${N} rows in each sink`);

    // 4. Privacy and secrets.
    const sql = connect(USER_PG_URL);
    const pgText = (await sql.unsafe(`select activity::text as t from gman.activities`)).map((r: any) => r.t).join("\n");
    const views = await sql.unsafe(`select activities, tool_calls, tool_failures, llm_requests from gman.sessions`);
    await sql.end();
    const cloudText = h.query(`SELECT payload::text FROM dev.dev_events WHERE tenant_id='${tenant}';`).map((r) => r[0]).join("\n");
    const localText = fs.readdirSync(path.join(L.root, "sessions")).map((f) => fs.readFileSync(path.join(L.root, "sessions", f), "utf8")).join("\n");
    for (const c of CANARIES) for (const [name, text] of [["postgres", pgText], ["cloud", cloudText], ["local", localText]] as const) assert.ok(!text.includes(c), `${c} reached ${name}`);
    const journal = fs.readFileSync(path.join(L.root, "journal", "records.log"), "latin1");
    assert.ok(CANARIES.slice(0, 2).every((c) => journal.includes(c)), "sanity: the canaries were in what was recorded");
    const files: string[] = [];
    const walk = (d: string) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.isFile() && files.push(path.join(d, e.name))));
    walk(L.root);
    const leaks = files.filter((f) => f !== path.join(L.root, ".env") && fs.readFileSync(f, "latin1").includes(USER_PG_PASSWORD));
    assert.deepStrictEqual(leaks, [], "postgres password only in ~/.gman/.env");
    assert.ok(!cli.join("\n").includes(USER_PG_PASSWORD), "password never printed by the CLI");
    assert.strictEqual(fs.statSync(path.join(L.root, ".env")).mode & 0o777, 0o600);

    // The session read back from the user's database matches the local copy.
    const fromPg = JSON.parse(await run(["open", "--from", "pg", "--json", "--no-open"]));
    const fromLocal = JSON.parse(await run(["open", "--json", "--no-open"]));
    for (const k of ["session_id", "activities", "by_type", "tool_calls", "tool_failures", "joined_tool_calls", "llm_requests", "input_tokens", "output_tokens", "cost_usd"]) assert.deepStrictEqual(fromPg[k], fromLocal[k], k);
    assert.deepStrictEqual(
      { activities: Number(views[0].activities), tool_calls: Number(views[0].tool_calls), tool_failures: Number(views[0].tool_failures), llm_requests: Number(views[0].llm_requests) },
      { activities: fromLocal.activities, tool_calls: fromLocal.tool_calls, tool_failures: fromLocal.tool_failures, llm_requests: fromLocal.llm_requests },
      "the sessions view agrees with the viewer"
    );
    stamp("privacy: no canary in any sink; password only in .env; open --from pg matches the local viewer");
    console.log(
      "RESULT " +
        JSON.stringify({ activities: N, by_type: fromLocal.by_type, local: N, cloud: N, postgres: N, pending_for_postgres_while_down: counts1.pg.pending, replay_refinalized: re.finalized, duplicates_after_replay: 0, canaries_leaked: 0, seconds: +((Date.now() - t0) / 1000).toFixed(1) })
    );
  } finally {
    await h?.teardown().catch(() => {});
    docker(["rm", "-f", USER_PG], true);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("FAIL:", e instanceof Error ? e.message : e);
    process.exit(1);
  }
);
