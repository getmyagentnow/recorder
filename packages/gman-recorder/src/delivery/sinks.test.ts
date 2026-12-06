// Sink configuration and the `gman sinks` CLI. Postgres-backed checks run when
// GMAN_TEST_PG_URL points at a server the test may create schemas in.
//   - no sinks.json: delivery resolves exactly as before (one sink)
//   - sinks.json + .env resolve to per-sink config; a sink that can't run is
//     "unavailable" with a typed reason instead of blocking the others
//   - the connection string lives only in ~/.gman/.env (0600) and never appears
//     in CLI output, sinks.json, status files, or doctor
//   - add/remove/sql/migrate/test/open --from through the real CLI
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { dispatch, type CliContext, type CliIO } from "../cli/dispatch.ts";
import { defaultRegistry } from "../adapter/registry.ts";
import { resolveRecorderDelivery, capturePaths } from "./bridge.ts";
import { setDeliveryTarget } from "./state.ts";
import { setForwarding } from "../consent/forwarding.ts";
import { login } from "../auth/credentials.ts";
import { readSinksConfig, readEnvFile, parseEnvFile, updateEnvFile, validateSinksConfig, envFilePath, sinksConfigPath, SinksConfigError } from "./sinks-config.ts";
import { Orchestrator } from "../../../gman-hooks/src/runtime/orchestrator.ts";
import { connect } from "../../../gman-hooks/src/delivery/sinks/postgres-sink.ts";

const PG = process.env.GMAN_TEST_PG_URL ?? "";
const KEY = "gman_dev_sk_" + "3".repeat(32);
const SID = "8f0c2a7e-1b2c-4d5e-9f60-718293a4b5c6";

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

function ctxFor(L: GmanLayout, io: Partial<CliIO> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = { L, env: {} as NodeJS.ProcessEnv, registry: defaultRegistry(), io: { out: (s) => out.push(s), err: (s) => err.push(s), ...io } };
  return { ctx, out, err, all: () => [...out, ...err].join("\n") };
}

const activity = (id: string, type: string, seq: number, extra: Record<string, unknown> = {}) => ({
  schema_version: "gman.activity.v1",
  event_id: id,
  activity_type: type,
  source: { provider: "claude_code", source_session_id: "src-1" },
  occurred_at: new Date(Date.UTC(2026, 0, 1, 10, 0, seq)).toISOString(),
  observed_at: new Date(Date.UTC(2026, 0, 1, 10, 0, seq)).toISOString(),
  sequence: seq,
  execution_status: "not_applicable",
  normalization_status: "parsed",
  correlation: {},
  provenance: { otel: true, hook: true, normalizer_version: "0.1.0" },
  content_scope: "metadata_only",
  privacy: { stripped_fields: [], preview_state: "absent", paths: "absent" },
  ...extra,
});

/** Every file under root except .env, as one string. */
function everythingButEnv(root: string): string {
  let text = "";
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && p !== path.join(root, ".env")) text += fs.readFileSync(p, "latin1");
    }
  };
  walk(root);
  return text;
}

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-sinks-"));
  let n = 0;
  const fresh = (): GmanLayout => {
    const p = path.join(tmp, `s${n++}`);
    fs.mkdirSync(p, { mode: 0o700 });
    return ensureLayout(path.join(p, ".gman"));
  };
  const schemas: string[] = [];
  try {
    await check("without sinks.json, delivery resolves exactly as before", () => {
      const L = fresh();
      assert.deepStrictEqual(resolveRecorderDelivery(L, {}), { status: "ready", target: { baseUrl: "http://127.0.0.1:9999" } });
      setDeliveryTarget(L, { kind: "local" });
      assert.deepStrictEqual(resolveRecorderDelivery(L, {}), { status: "ready", target: { baseUrl: "http://127.0.0.1:9999" }, sink: "local-file" });
      assert.strictEqual(readSinksConfig(L), null);
    });

    await check("sinks.json validation refuses bad ids, duplicates, unknown types, unsafe schema names", () => {
      assert.throws(() => validateSinksConfig({ version: 1, sinks: [{ id: "Bad", type: "file" }] }), SinksConfigError);
      assert.throws(() => validateSinksConfig({ version: 1, sinks: [{ id: "a", type: "file" }, { id: "a", type: "gateway" }] }), /duplicate/);
      assert.throws(() => validateSinksConfig({ version: 1, sinks: [{ id: "a", type: "s3" }] }), /unknown type/);
      assert.throws(() => validateSinksConfig({ version: 1, sinks: [{ id: "a", type: "postgres", url_env: "X", schema: "x; drop" }] }), /schema/);
      assert.throws(() => validateSinksConfig({ version: 1, sinks: [] }), /no sinks/);
      assert.deepStrictEqual(validateSinksConfig({ version: 1, sinks: [{ id: "pg", type: "postgres", url_env: "PG_URL" }] }).sinks, [{ id: "pg", type: "postgres", url_env: "PG_URL", schema: "gman" }]);
    });

    await check(".env: values are kept as written, other lines survive updates, the file is 0600, and a loose-mode file is refused", () => {
      const L = fresh();
      fs.writeFileSync(envFilePath(L), "# mine\nOTHER=keep me\n", { mode: 0o600 });
      updateEnvFile(L, "GMAN_SINK_PG_URL", "postgres://u:p'w@h:5432/d?sslmode=require");
      assert.strictEqual(readEnvFile(L).get("GMAN_SINK_PG_URL"), "postgres://u:p'w@h:5432/d?sslmode=require");
      assert.strictEqual(readEnvFile(L).get("OTHER"), "keep me");
      assert.strictEqual(fs.statSync(envFilePath(L)).mode & 0o777, 0o600);
      updateEnvFile(L, "GMAN_SINK_PG_URL", null);
      assert.strictEqual(fs.readFileSync(envFilePath(L), "utf8"), "# mine\nOTHER=keep me\n");
      fs.chmodSync(envFilePath(L), 0o644);
      assert.throws(() => readEnvFile(L), /0600/);
      assert.deepStrictEqual([...parseEnvFile("A=1\n bad line\n#c\nB='x=y'\n")], [["A", "1"], ["B", "x=y"]]);
    });

    await check("each sink resolves on its own: a missing URL or cloud credential makes only that sink unavailable", () => {
      const L = fresh();
      fs.writeFileSync(sinksConfigPath(L), JSON.stringify({ version: 1, legacy_sink: "local", sinks: [{ id: "local", type: "file" }, { id: "cloud", type: "gateway" }, { id: "pg", type: "postgres", url_env: "GMAN_SINK_PG_URL" }] }), { mode: 0o600 });
      let d = resolveRecorderDelivery(L, {});
      assert.strictEqual(d.status, "ready");
      assert.deepStrictEqual(d.status === "ready" && d.sinks, [
        { id: "local", type: "file" },
        { id: "cloud", type: "unavailable", reason: "no_cloud_target" },
        { id: "pg", type: "unavailable", reason: "postgres_url_missing" },
      ]);
      updateEnvFile(L, "GMAN_SINK_PG_URL", "postgres://u:pw@db.example.com:5432/app");
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example" });
      setForwarding(L, true);
      login(L, KEY);
      d = resolveRecorderDelivery(L, {});
      assert.ok(d.status === "ready" && d.sinks);
      assert.deepStrictEqual(d.sinks.map((s) => `${s.id}:${s.type}`), ["local:file", "cloud:gateway", "pg:postgres"]);
      assert.strictEqual(d.target.baseUrl, "https://gw.example");
      assert.strictEqual(d.legacySink, "local");
      assert.strictEqual(d.cloudConsent, true);
    });

    await check("an unavailable sink pauses its own worker with the reason; the file sink still writes", async () => {
      const L = fresh();
      fs.writeFileSync(sinksConfigPath(L), JSON.stringify({ version: 1, sinks: [{ id: "local", type: "file" }, { id: "pg", type: "postgres", url_env: "GMAN_SINK_PG_URL" }] }), { mode: 0o600 });
      const orch = new Orchestrator({ paths: capturePaths(L), delivery: resolveRecorderDelivery(L, {}), env: {} });
      orch.capture.outbox.enqueue({ event_id: "ev-00000001", session_id: SID, activity: activity("ev-00000001", "session.start", 0), source_offsets: [0] }, 0);
      await Promise.all(orch.workers.map((w) => w.pump(0)));
      const [local, pg] = orch.workers.map((w) => w.snapshot());
      assert.strictEqual(local.delivered, 1);
      assert.deepStrictEqual([pg.paused, pg.pausedReason], [true, "postgres_url_missing"]);
      assert.ok(fs.existsSync(path.join(L.root, "worker-state.pg.json")));
      const { ctx, out } = ctxFor(L);
      assert.strictEqual(await dispatch(["sinks", "list"], ctx), 1);
      assert.match(out.join("\n"), /pg\s+PAUSED \(postgres_url_missing\)/);
      assert.match(out.join("\n"), /fix: gman sinks remove pg && gman sinks add postgres pg/);
    });

    await check("sinks add refuses a malformed connection string without saving or echoing it", async () => {
      const L = fresh();
      const { ctx, all } = ctxFor(L, { stdin: "mysql://root:hunter2@db/app\n", isStdinTTY: false });
      assert.strictEqual(await dispatch(["sinks", "add", "postgres", "pg", "--url-stdin", "--no-test"], ctx), 2);
      assert.ok(!all().includes("hunter2"));
      assert.ok(!fs.existsSync(envFilePath(L)) && !fs.existsSync(sinksConfigPath(L)));
    });

    await check("sinks add (no test) seeds sinks.json from the current destination and stores the URL only in .env", async () => {
      const L = fresh();
      setDeliveryTarget(L, { kind: "local" });
      const url = "postgres://writer:s3cr3t-pw-xyz@db.example.com:6543/app?sslmode=require";
      const { ctx, all } = ctxFor(L, { stdin: url + "\n", isStdinTTY: false });
      assert.strictEqual(await dispatch(["sinks", "add", "postgres", "pg-main", "--url-stdin", "--no-test", "--schema", "agents"], ctx), 0);
      assert.deepStrictEqual(readSinksConfig(L), { version: 1, legacy_sink: "local", sinks: [{ id: "local", type: "file" }, { id: "pg-main", type: "postgres", url_env: "GMAN_SINK_PG_MAIN_URL", schema: "agents" }] });
      assert.strictEqual(readEnvFile(L).get("GMAN_SINK_PG_MAIN_URL"), url);
      assert.match(all(), /writer@db\.example\.com:6543\/app/);
      assert.match(all(), /receives activity recorded from now on/);
      assert.ok(!all().includes("s3cr3t-pw-xyz"), "password never printed");
      assert.ok(!everythingButEnv(L.root).includes("s3cr3t-pw-xyz"), "password only in .env");
      // A second sink with the same name is refused; sql prints the schema it was given.
      const again = ctxFor(L, { stdin: url, isStdinTTY: false });
      assert.strictEqual(await dispatch(["sinks", "add", "postgres", "pg-main", "--url-stdin", "--no-test"], again.ctx), 1);
      const sql = ctxFor(L);
      assert.strictEqual(await dispatch(["sinks", "sql", "pg-main"], sql.ctx), 0);
      assert.match(sql.out.join("\n"), /create table "agents"\.activities/);
      // Remove takes its secret with it and refuses to remove the last sink.
      const rm = ctxFor(L);
      assert.strictEqual(await dispatch(["sinks", "remove", "pg-main"], rm.ctx), 0);
      assert.strictEqual(readEnvFile(L).has("GMAN_SINK_PG_MAIN_URL"), false);
      assert.strictEqual(await dispatch(["sinks", "remove", "local"], ctxFor(L).ctx), 1);
    });

    await check("sinks add gateway keeps the existing sinks and says when cloud isn't set up", async () => {
      const L = fresh();
      fs.writeFileSync(sinksConfigPath(L), JSON.stringify({ version: 1, legacy_sink: "local", sinks: [{ id: "local", type: "file" }] }), { mode: 0o600 });
      const add = ctxFor(L);
      assert.strictEqual(await dispatch(["sinks", "add", "gateway", "cloud"], add.ctx), 0);
      assert.match(add.out.join("\n"), /cloud isn't set up yet/);
      assert.deepStrictEqual(readSinksConfig(L)!.sinks.map((s) => s.id), ["local", "cloud"]);
      assert.strictEqual(await dispatch(["sinks", "add", "gateway", "cloud2"], ctxFor(L).ctx), 1, "only one gateway sink");
    });

    if (!PG) {
      console.log("  SKIP  postgres-backed checks (set GMAN_TEST_PG_URL)");
    } else {
      await check("with a real server: add tests the connection, migrate creates the schema, open --from reads a session back", async () => {
        const L = fresh();
        setDeliveryTarget(L, { kind: "local" });
        const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
        schemas.push(schema);
        const add = ctxFor(L, { stdin: PG, isStdinTTY: false });
        assert.strictEqual(await dispatch(["sinks", "add", "postgres", "pg", "--url-stdin", "--schema", schema], add.ctx), 0, add.all());
        assert.match(add.all(), /connected to/);
        assert.match(add.all(), /next: create its tables/);
        const test1 = ctxFor(L);
        assert.strictEqual(await dispatch(["sinks", "test", "pg"], test1.ctx), 1);
        assert.match(test1.out.join("\n"), /fix: gman sinks migrate pg/);
        const mig = ctxFor(L);
        assert.strictEqual(await dispatch(["sinks", "migrate", "pg"], mig.ctx), 2, "non-interactive without --yes refuses");
        const mig2 = ctxFor(L);
        assert.strictEqual(await dispatch(["sinks", "migrate", "pg", "--yes"], mig2.ctx), 0, mig2.all());
        assert.match(mig2.out.join("\n"), /applying 0001_activities/);
        assert.strictEqual(await dispatch(["sinks", "test", "pg"], ctxFor(L).ctx), 0);

        // Deliver a session through the daemon's code path to both sinks.
        const orch = new Orchestrator({ paths: capturePaths(L), delivery: resolveRecorderDelivery(L, {}), env: {} });
        const acts = [activity("ev-00000001", "session.start", 0), activity("ev-00000002", "tool.call", 1, { execution_status: "failure", tool: { name: "Bash", is_mcp: false } }), activity("ev-00000003", "llm.request", 2, { llm: { model: "m", input_tokens: 7, output_tokens: 3 } })];
        for (const a of acts) orch.capture.outbox.enqueue({ event_id: a.event_id, session_id: SID, activity: a, source_offsets: [0] }, 0);
        await Promise.all(orch.workers.map((w) => w.pump(0)));
        await orch.stop().catch(() => {});
        assert.deepStrictEqual(orch.capture.outbox.sinkCounts(), { local: { pending: 0, acked: 3, quarantined: 0, evicted: 0 }, pg: { pending: 0, acked: 3, quarantined: 0, evicted: 0 } });

        const local = ctxFor(L);
        assert.strictEqual(await dispatch(["open", "--json", "--no-open"], local.ctx), 0);
        const fromPg = ctxFor(L);
        assert.strictEqual(await dispatch(["open", "--from", "pg", "--json", "--no-open"], fromPg.ctx), 0, fromPg.all());
        const a = JSON.parse(local.out[0]);
        const b = JSON.parse(fromPg.out[0]);
        for (const k of ["session_id", "activities", "by_type", "tool_calls", "tool_failures", "llm_requests", "input_tokens", "output_tokens", "first_at", "last_at"]) assert.deepStrictEqual(b[k], a[k], k);
        assert.strictEqual(b.source, "pg");
        const pw = new URL(PG).password;
        if (pw) assert.ok(!everythingButEnv(L.root).includes(pw), "password only in .env");
      });
    }
  } finally {
    if (PG && schemas.length) {
      const sql = connect(PG);
      for (const s of schemas) await sql.unsafe(`drop schema if exists "${s}" cascade`);
      await sql.end();
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\nsinks: ${passed} checks passed`);
};
