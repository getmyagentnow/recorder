// Runs against real Postgres servers listed in GMAN_TEST_PG_URLS (comma
// separated), e.g. postgres://postgres:pw@127.0.0.1:55413/gman_test. Skipped
// when unset. Each test works in its own schema and drops it afterwards.
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, describe, expect, it } from "vitest";
import { DeliveryWorker, DurableOutbox, PostgresSink, applyMigrations, connect, describeUrl, migrationScript, schemaVersion, REQUIRED_VERSION } from "../src";
import type { DeliveryItem } from "../src";

const URLS = (process.env.GMAN_TEST_PG_URLS ?? "").split(",").filter(Boolean);
const SID = "8f0c2a7e-1b2c-4d5e-9f60-718293a4b5c6";
const t0 = Date.UTC(2026, 0, 1, 10, 0, 0);

const activity = (id: string, type: string, extra: Record<string, unknown> = {}, seq = 0) => ({
  schema_version: "gman.activity.v1",
  event_id: id,
  activity_type: type,
  source: { provider: "claude_code", source_session_id: "src-1" },
  occurred_at: new Date(t0 + seq * 1000).toISOString(),
  observed_at: new Date(t0 + seq * 1000 + 50).toISOString(),
  sequence: seq,
  execution_status: "not_applicable",
  normalization_status: "parsed",
  correlation: {},
  provenance: { otel: true, hook: false, normalizer_version: "0.1.0" },
  content_scope: "metadata_only",
  privacy: { stripped_fields: [], preview_state: "absent", paths: "absent" },
  ...extra,
});

const REPO_ID = "0123456789abcdef0123456789abcdef";
const BRANCH_ID = "fedcba9876543210fedcba9876543210";
const SESSION = [
  activity("ev-00000001", "session.start", { provenance: { otel: false, hook: true, normalizer_version: "0.1.0" }, session: { cwd_present: true, duplicates_collapsed: 0, repo: { id: REPO_ID, branch_id: BRANCH_ID } } }, 0),
  activity("ev-00000002", "llm.request", { llm: { model: "claude-haiku", input_tokens: 100, cache_read_tokens: 4000, cache_creation_tokens: 300, output_tokens: 20, cost_usd: 0.000125 } }, 1),
  activity("ev-00000003", "tool.call", { execution_status: "success", tool: { name: "Read", is_mcp: false, duration_ms: 12 }, provenance: { otel: true, hook: true, normalizer_version: "0.1.0" } }, 2),
  activity("ev-00000004", "tool.call", { execution_status: "failure", tool: { name: "Bash", is_mcp: false, error_kind: "tool_error", exit_code: 127, command_category: "script" }, provenance: { otel: false, hook: true, normalizer_version: "0.1.0", orphan_reason: "hook_only" } }, 3),
  activity("ev-00000005", "subagent.lifecycle", { subagent: { agent_type: "general-purpose", phase: "start" } }, 4),
  activity("ev-00000006", "llm.request", { llm: { model: "claude-haiku", input_tokens: 50, output_tokens: 5, cost_usd: 0.0000625 } }, 5),
  activity("ev-00000007", "capture.gap", { normalization_status: "unsupported" }, 6),
];
const env = (a: any) => ({ event_id: a.event_id, session_id: SID, activity: a });
const item = (a: any): DeliveryItem => ({ event_id: a.event_id, session_id: SID, activity: a, source_offsets: [0] });

const schemas: Array<{ url: string; schema: string }> = [];
const fresh = (url: string) => {
  const schema = `t_${Math.random().toString(36).slice(2, 10)}`;
  schemas.push({ url, schema });
  return schema;
};
afterAll(async () => {
  for (const { url, schema } of schemas) {
    const sql = connect(url);
    await sql.unsafe(`drop schema if exists "${schema}" cascade`);
    await sql.end();
  }
});

describe.skipIf(URLS.length === 0).each(URLS.map((u) => [describeUrl(u), u]))("PostgresSink on %s", (_label, url) => {
  it("migrations apply once, in order, and a second run applies nothing", async () => {
    const schema = fresh(url);
    const sql = connect(url);
    try {
      expect(await schemaVersion(sql, schema)).toBeNull();
      expect(await applyMigrations(sql, schema)).toEqual(["0001_activities", "0002_views", "0003_cache_tokens", "0004_exit_codes_and_repo"]);
      expect(await applyMigrations(sql, schema)).toEqual([]);
      expect(await schemaVersion(sql, schema)).toBe(REQUIRED_VERSION);
    } finally {
      await sql.end();
    }
  });

  it("the printed script is what a DBA can run by hand to the same result", async () => {
    const schema = fresh(url);
    const sql = connect(url);
    try {
      await sql.unsafe(migrationScript(schema));
      expect(await schemaVersion(sql, schema)).toBe(REQUIRED_VERSION);
      expect(await applyMigrations(sql, schema)).toEqual([]);
    } finally {
      await sql.end();
    }
  });

  it("writes a session idempotently: a second delivery is all duplicates and adds no rows", async () => {
    const schema = fresh(url);
    const sql = connect(url);
    await applyMigrations(sql, schema);
    const sink = new PostgresSink({ id: "pg", url, schema });
    try {
      expect((await sink.deliver(SESSION.map(env))).map((r) => r.outcome)).toEqual(SESSION.map(() => "ack"));
      expect((await sink.deliver(SESSION.map(env))).map((r) => r.outcome)).toEqual(SESSION.map(() => "duplicate"));
      const rows = await sql.unsafe(`select event_id, activity from "${schema}".activities order by event_id`);
      expect(rows.length).toBe(SESSION.length);
      // Stored verbatim: the jsonb is the contract record, byte for byte after JSON round trip.
      for (const r of rows) expect(r.activity).toEqual(SESSION.find((a) => a.event_id === r.event_id));
    } finally {
      await sink.close();
      await sql.end();
    }
  });

  it("replaying the whole outbox through the worker creates no duplicates", async () => {
    const schema = fresh(url);
    const sql = connect(url);
    await applyMigrations(sql, schema);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-pgw-"));
    const sink = new PostgresSink({ id: "pg", url, schema, maxBatch: 3 });
    try {
      const outbox = new DurableOutbox(path.join(dir, "outbox"), { sinks: ["pg"] });
      for (const a of SESSION) outbox.enqueue(item(a), 0);
      const w = new DeliveryWorker({ outbox: outbox.forSink("pg"), sink, rand: () => 0.5, stateFile: path.join(dir, "w.json") });
      await w.pump(0);
      expect(w.pendingCount()).toBe(0);
      // Replay: lose the outbox progress entirely (as if the acks were never written) and deliver again.
      fs.rmSync(path.join(dir, "outbox"), { recursive: true });
      const again = new DurableOutbox(path.join(dir, "outbox"), { sinks: ["pg"] });
      for (const a of SESSION) again.enqueue(item(a), 0);
      const w2 = new DeliveryWorker({ outbox: again.forSink("pg"), sink, rand: () => 0.5, stateFile: path.join(dir, "w2.json") });
      await w2.pump(0);
      expect(w2.pendingCount()).toBe(0);
      expect(w2.snapshot().delivered).toBe(SESSION.length); // duplicates count as delivered
      const [{ n }] = await sql.unsafe(`select count(*)::int as n from "${schema}".activities`);
      expect(n).toBe(SESSION.length);
    } finally {
      await sink.close();
      await sql.end();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("one bad record is isolated and rejected; the rest of its batch is written", async () => {
    const schema = fresh(url);
    const sql = connect(url);
    await applyMigrations(sql, schema);
    const sink = new PostgresSink({ id: "pg", url, schema });
    try {
      const bad = activity("ev-bad00001", "tool.call", { tool: { name: "bad\u0000name", is_mcp: false } }, 9); // jsonb refuses NUL
      const r = await sink.deliver([env(SESSION[0]), env(bad), env(SESSION[1])]);
      expect(r.map((x) => `${x.event_id}:${x.outcome}`).sort()).toEqual(["ev-00000001:ack", "ev-00000002:ack", "ev-bad00001:reject"]);
      expect(r.find((x) => x.outcome === "reject")!.reason).toMatch(/^postgres_rejected_22/);
    } finally {
      await sink.close();
      await sql.end();
    }
  });

  it("the views report the same figures the local viewer computes", async () => {
    const schema = fresh(url);
    const sql = connect(url);
    await applyMigrations(sql, schema);
    const sink = new PostgresSink({ id: "pg", url, schema });
    try {
      await sink.deliver(SESSION.map(env));
      const [s] = await sql.unsafe(`select * from "${schema}".sessions where session_id = $1`, [SID]);
      expect({
        activities: Number(s.activities), llm_requests: Number(s.llm_requests), tool_calls: Number(s.tool_calls), tool_failures: Number(s.tool_failures),
        joined_tool_calls: Number(s.joined_tool_calls), hook_only_tool_calls: Number(s.hook_only_tool_calls), subagents: Number(s.subagents), capture_gaps: Number(s.capture_gaps),
        input_tokens: Number(s.input_tokens), output_tokens: Number(s.output_tokens), cost_usd: Number(s.cost_usd), provider_session_id: s.provider_session_id,
      }).toEqual({ activities: 7, llm_requests: 2, tool_calls: 2, tool_failures: 1, joined_tool_calls: 1, hook_only_tool_calls: 1, subagents: 1, capture_gaps: 1, input_tokens: 150, output_tokens: 25, cost_usd: 0.000188, provider_session_id: "src-1" });
      expect(new Date(s.first_at).getTime()).toBe(t0);
      // 0003: cache tokens, and total input = uncached + cache read + cache creation.
      expect({ cache_read_tokens: Number(s.cache_read_tokens), cache_creation_tokens: Number(s.cache_creation_tokens), total_input_tokens: Number(s.total_input_tokens) })
        .toEqual({ cache_read_tokens: 4000, cache_creation_tokens: 300, total_input_tokens: 4450 });
      const [llm] = await sql.unsafe(`select input_tokens, cache_read_tokens, cache_creation_tokens from "${schema}".session_timeline where event_id = 'ev-00000002'`);
      expect([Number(llm.input_tokens), Number(llm.cache_read_tokens), Number(llm.cache_creation_tokens)]).toEqual([100, 4000, 300]);
      const timeline = await sql.unsafe(`select activity_type, subject, status from "${schema}".session_timeline where session_id = $1 order by at nulls last, sequence`, [SID]);
      expect(timeline.map((r: any) => r.activity_type)).toEqual(SESSION.map((a) => a.activity_type));
      expect(timeline[2]).toMatchObject({ subject: "Read", status: "success" });
      const tools = await sql.unsafe(`select tool, status, from_hook, from_telemetry from "${schema}".tool_calls order by at`);
      expect(tools).toEqual([{ tool: "Read", status: "success", from_hook: true, from_telemetry: true }, { tool: "Bash", status: "failure", from_hook: true, from_telemetry: false }]);
      // 0004: exit codes and categories on tool calls and the timeline; the session's repository.
      const codes = await sql.unsafe(`select tool, exit_code, command_category from "${schema}".tool_calls order by at`);
      expect(codes).toEqual([{ tool: "Read", exit_code: null, command_category: null }, { tool: "Bash", exit_code: 127, command_category: "script" }]);
      const [bash] = await sql.unsafe(`select exit_code, command_category from "${schema}".session_timeline where event_id = 'ev-00000004'`);
      expect(bash).toEqual({ exit_code: 127, command_category: "script" });
      expect({ repo_id: s.repo_id, branch_id: s.branch_id, repo: s.repo, branch: s.branch, test_runs: Number(s.test_runs) })
        .toEqual({ repo_id: REPO_ID, branch_id: BRANCH_ID, repo: null, branch: null, test_runs: 0 });
    } finally {
      await sink.close();
      await sql.end();
    }
  });

  it("plain repository and branch names reach Postgres only with GMAN_PLAIN_REPO_NAMES=1", async () => {
    const named = activity("ev-repo0001", "session.start", { session: { cwd_present: true, duplicates_collapsed: 0, repo: { id: REPO_ID, branch_id: BRANCH_ID, name: "github.com/acme/secret-api", branch: "feat/unreleased-thing" } } }, 0);
    const cases: Array<[string, NodeJS.ProcessEnv, { repo: string | null; branch: string | null }]> = [
      ["default", {}, { repo: null, branch: null }],
      ["opted in", { GMAN_PLAIN_REPO_NAMES: "1" }, { repo: "github.com/acme/secret-api", branch: "feat/unreleased-thing" }],
    ];
    for (const [label, workerEnv, expected] of cases) {
      const schema = fresh(url);
      const sql = connect(url);
      await applyMigrations(sql, schema);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-pgr-"));
      const sink = new PostgresSink({ id: "pg", url, schema });
      try {
        const outbox = new DurableOutbox(path.join(dir, "outbox"), { sinks: ["pg"] });
        outbox.enqueue(item(named), 0);
        const w = new DeliveryWorker({ outbox: outbox.forSink("pg"), sink, rand: () => 0.5, stateFile: path.join(dir, "w.json"), env: workerEnv });
        await w.pump(0);
        expect(w.pendingCount(), label).toBe(0);
        const [row] = await sql.unsafe(`select activity::text as t from "${schema}".activities`);
        const [s] = await sql.unsafe(`select repo_id, repo, branch from "${schema}".sessions`);
        expect({ repo: s.repo, branch: s.branch }, label).toEqual(expected);
        expect(s.repo_id, label).toBe(REPO_ID);
        if (expected.repo === null) {
          expect(row.t, label).not.toContain("secret-api");
          expect(row.t, label).not.toContain("unreleased");
        }
      } finally {
        await sink.close();
        await sql.end();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("an unmigrated schema pauses with a typed reason, and health says how to fix it", async () => {
    const schema = fresh(url);
    const sink = new PostgresSink({ id: "pg-main", url, schema });
    try {
      const [r] = await sink.deliver([env(SESSION[0])]);
      expect(r).toMatchObject({ outcome: "pause", reason: "postgres_schema_missing" });
      expect((await sink.health()).detail).toMatch(/gman sinks migrate pg-main/);
    } finally {
      await sink.close();
    }
  });

  it("a wrong password pauses; an unreachable server retries; neither leaks the connection string", async () => {
    const u = new URL(url);
    u.password = "definitely-wrong-pw-1234";
    const wrong = new PostgresSink({ id: "pg", url: u.toString(), schema: "gman" });
    const down = new PostgresSink({ id: "pg", url: url.replace(/:\d+\//, ":1/"), schema: "gman" });
    try {
      const [a] = await wrong.deliver([env(SESSION[0])]);
      expect(a).toMatchObject({ outcome: "pause", reason: "postgres_auth_failed" });
      const [b] = await down.deliver([env(SESSION[0])]);
      expect(b).toMatchObject({ outcome: "retry", reason: "postgres_unreachable" });
      const everything = JSON.stringify([a, b, await wrong.health(), await down.health()]);
      expect(everything).not.toContain("definitely-wrong-pw-1234");
      expect(everything).not.toContain(new URL(url).password);
    } finally {
      await wrong.close();
      await down.close();
    }
  });
});

describe("Postgres helpers (no server)", () => {
  it("describeUrl never shows the password or query", () => {
    expect(describeUrl("postgres://alice:s3cret@db.example.com:6543/app?sslmode=require&password=x")).toBe("alice@db.example.com:6543/app");
  });
  it("refuses a schema name that isn't a plain identifier", () => {
    expect(() => new PostgresSink({ id: "pg", url: "postgres://u@h/d", schema: 'x"; drop table y; --' })).toThrow();
    expect(() => migrationScript("Bad-Name")).toThrow();
  });
});
