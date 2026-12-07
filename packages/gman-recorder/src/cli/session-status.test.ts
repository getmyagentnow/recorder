// T2-S5: `gman status` surfaces the local -> cloud session mapping and a
// cockpit deep link, so an operator can name the session they just ran.
//
// What the output is allowed to establish: a Claude Code session id was seen
// by the capture layer and given a stable GMAN UUID. Nothing more — not that
// the session was delivered, not that it is visible in the cockpit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { defaultRegistry } from "../adapter/registry.ts";
import { dispatch, EXIT, type CliContext, type CliIO } from "./dispatch.ts";
import { capturePaths } from "../delivery/bridge.ts";
import { setDeliveryTarget } from "../delivery/state.ts";
import { writeSinksConfig } from "../delivery/sinks-config.ts";
import { login } from "../auth/credentials.ts";

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const KEY = "gman_live_ABCDEFGH1234567890";
const env = (o: Record<string, string> = {}) => o as unknown as NodeJS.ProcessEnv;

function makeCtx(L: GmanLayout, envVars: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const cio: CliIO = { out: (s) => out.push(s), err: (s) => err.push(s) };
  const ctx: CliContext = { L, env: env(envVars), registry: defaultRegistry(), io: cio };
  return { ctx, out, err, all: () => [...out, ...err].join("\n") };
}

/** Write a sessions.json exactly as the hooks SessionMap persists it. */
function writeSessionMap(L: GmanLayout, entries: Record<string, string>) {
  const file = capturePaths(L).sessionMap;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(entries), { mode: 0o600 });
}

const GMAN_A = "11111111-1111-4111-8111-111111111111";
const GMAN_B = "22222222-2222-4222-8222-222222222222";

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-s5-"));
  let n = 0;
  const freshEnv = (): GmanLayout => {
    const parent = path.join(tmp, `e${n++}`);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    return ensureLayout(path.join(parent, ".gman"));
  };

  try {
    await check("status --json emits a sessions array, one entry per mapping, with the cockpit deep link", async () => {
      const L = freshEnv();
      writeSessionMap(L, { "claude-abc": GMAN_A, "claude-def": GMAN_B });
      const t = makeCtx(L);
      const code = await dispatch(["status", "--json"], t.ctx);
      assert.strictEqual(code, EXIT.OK);
      assert.strictEqual(t.out.length, 1, "JSON mode emits exactly one line");
      const j = JSON.parse(t.out[0]);
      assert.ok(Array.isArray(j.sessions));
      assert.strictEqual(j.sessions.length, 2);
      assert.deepStrictEqual(j.sessions[0], {
        claude_session_id: "claude-abc",
        gman_session_id: GMAN_A,
        cockpit_url: `https://getmyagentnow.com/cockpit/dev/sessions/${GMAN_A}`,
      });
    });

    await check("the deep link honours GMAN_DASHBOARD_URL and never doubles its slash", async () => {
      const L = freshEnv();
      writeSessionMap(L, { "claude-abc": GMAN_A });
      const t = makeCtx(L, { GMAN_DASHBOARD_URL: "https://preview.example.com/" });
      await dispatch(["status", "--json"], t.ctx);
      const j = JSON.parse(t.out[0]);
      assert.strictEqual(j.sessions[0].cockpit_url, `https://preview.example.com/cockpit/dev/sessions/${GMAN_A}`);
    });

    await check("output is deterministic: the same mapping yields byte-identical JSON across runs", async () => {
      const L = freshEnv();
      writeSessionMap(L, { "claude-abc": GMAN_A, "claude-def": GMAN_B });
      const a = makeCtx(L);
      const b = makeCtx(L);
      await dispatch(["status", "--json"], a.ctx);
      await dispatch(["status", "--json"], b.ctx);
      assert.strictEqual(a.out[0], b.out[0]);
    });

    await check("an absent mapping file reports an empty array, not an error", async () => {
      const L = freshEnv();
      const t = makeCtx(L);
      const code = await dispatch(["status", "--json"], t.ctx);
      assert.strictEqual(code, EXIT.OK);
      assert.deepStrictEqual(JSON.parse(t.out[0]).sessions, []);
    });

    await check("a corrupt mapping file reports empty rather than throwing", async () => {
      const L = freshEnv();
      const file = capturePaths(L).sessionMap;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, "{not json", { mode: 0o600 });
      const t = makeCtx(L);
      const code = await dispatch(["status", "--json"], t.ctx);
      assert.strictEqual(code, EXIT.OK);
      assert.deepStrictEqual(JSON.parse(t.out[0]).sessions, []);
    });

    await check("non-string and empty mapping values are skipped, never emitted as a link", async () => {
      const L = freshEnv();
      const file = capturePaths(L).sessionMap;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify({ good: GMAN_A, bad: 7, empty: "" }), { mode: 0o600 });
      const t = makeCtx(L);
      await dispatch(["status", "--json"], t.ctx);
      const j = JSON.parse(t.out[0]);
      assert.strictEqual(j.sessions.length, 1);
      assert.strictEqual(j.sessions[0].gman_session_id, GMAN_A);
    });

    await check("the human format prints the latest mapping and its link in the established label style", async () => {
      const L = freshEnv();
      writeSessionMap(L, { "claude-abc": GMAN_A, "claude-def": GMAN_B });
      const t = makeCtx(L);
      await dispatch(["status"], t.ctx);
      assert.ok(t.out.some((l) => l === `session:  ${GMAN_B}`), t.all());
      assert.ok(t.out.some((l) => l === `cockpit:  https://getmyagentnow.com/cockpit/dev/sessions/${GMAN_B}`), t.all());
    });

    await check("the human format stays silent when nothing is mapped", async () => {
      const L = freshEnv();
      const t = makeCtx(L);
      await dispatch(["status"], t.ctx);
      assert.ok(!t.all().includes("session:"), t.all());
      assert.ok(!t.all().includes("cockpit:"), t.all());
    });

    await check("no credential ever appears in either status format", async () => {
      const L = freshEnv();
      await login(L, KEY, env());
      writeSessionMap(L, { "claude-abc": GMAN_A });
      const j = makeCtx(L);
      const h = makeCtx(L);
      await dispatch(["status", "--json"], j.ctx);
      await dispatch(["status"], h.ctx);
      assert.ok(!j.all().includes(KEY), "json output leaked the key");
      assert.ok(!h.all().includes(KEY), "human output leaked the key");
    });

    await check("the mapping output claims nothing about delivery or cockpit visibility", async () => {
      const L = freshEnv();
      writeSessionMap(L, { "claude-abc": GMAN_A });
      const t = makeCtx(L);
      await dispatch(["status", "--json"], t.ctx);
      const j = JSON.parse(t.out[0]);
      // The entry carries identifiers and a link — no state, no verdict, no
      // "recorded"/"delivered"/"visible" claim of any kind.
      assert.deepStrictEqual(Object.keys(j.sessions[0]).sort(), ["claude_session_id", "cockpit_url", "gman_session_id"]);
    });

    await check("local-only delivery prints no cockpit link (nothing was uploaded); the viewer hint instead", async () => {
      const L = freshEnv();
      setDeliveryTarget(L, { kind: "local" });
      writeSessionMap(L, { "claude-abc": GMAN_A });
      const j = makeCtx(L);
      await dispatch(["status", "--json"], j.ctx);
      assert.strictEqual(JSON.parse(j.out[0]).sessions[0].cockpit_url, null);
      const h = makeCtx(L);
      await dispatch(["status"], h.ctx);
      assert.ok(!h.all().includes("cockpit:"), h.all());
      assert.ok(h.out.some((l) => /^view: +.* open \(sessions stay on this machine\)$/.test(l)), h.all());
    });

    await check("local target plus a gateway sink keeps the cockpit link", async () => {
      const L = freshEnv();
      setDeliveryTarget(L, { kind: "local" });
      writeSinksConfig(L, { version: 1, sinks: [{ id: "local", type: "file" }, { id: "cloud", type: "gateway" }] });
      writeSessionMap(L, { "claude-abc": GMAN_A });
      const t = makeCtx(L);
      await dispatch(["status", "--json"], t.ctx);
      assert.strictEqual(JSON.parse(t.out[0]).sessions[0].cockpit_url, `https://getmyagentnow.com/cockpit/dev/sessions/${GMAN_A}`);
    });

    await check("a cloud target keeps the cockpit link", async () => {
      const L = freshEnv();
      setDeliveryTarget(L, { kind: "external", id: "https://api.getmyagentnow.com" });
      writeSessionMap(L, { "claude-abc": GMAN_A });
      const t = makeCtx(L);
      await dispatch(["status"], t.ctx);
      assert.ok(t.out.some((l) => l === `cockpit:  https://getmyagentnow.com/cockpit/dev/sessions/${GMAN_A}`), t.all());
    });

    console.log(`\nsession-status: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
