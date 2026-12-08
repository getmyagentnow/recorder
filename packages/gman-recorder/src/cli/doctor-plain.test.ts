// Plain `gman doctor` (installs made by `init`): problems in the recorder's own
// state are checks with a fix, and each one makes doctor exit non-zero. Runs
// under temp HOME and GMAN_HOME directories only.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ensureLayout, type GmanLayout } from "../runtime/paths.ts";
import { runInit } from "../init/init.ts";
import { RECORDER_VERSION } from "./version.ts";
import { defaultRegistry } from "../adapter/registry.ts";
import { dispatch, EXIT, type CliContext } from "./dispatch.ts";
import { setDeliveryTarget } from "../delivery/state.ts";
import { setForwarding } from "../consent/forwarding.ts";
import { login } from "../auth/credentials.ts";
import { recordVerdicts } from "../health/compat.ts";
import { ENVELOPE_VERSION_SPOKEN, HEALTH_SCHEMA } from "../health/report.ts";
import { identityJournalPath } from "../health/identity.ts";

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-doctor-plain-"));
  try {
    const home = path.join(tmp, "home");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    fs.mkdirSync(path.join(tmp, "g"), { mode: 0o700 });
    const L: GmanLayout = ensureLayout(path.join(tmp, "g", ".gman"));
    const artifact = path.join(tmp, "gman.js");
    fs.writeFileSync(artifact, `#!/usr/bin/env node\nif (process.argv[2] === "version") console.log(JSON.stringify({ recorder: ${JSON.stringify(RECORDER_VERSION)} }));\n`, { mode: 0o755 });
    const baseEnv = { HOME: home, PATH: process.env.PATH } as NodeJS.ProcessEnv;
    const r = await runInit({ L, env: baseEnv, cwd: fs.realpathSync(repo), artifactPath: artifact, version: RECORDER_VERSION, scope: "project", otel: true, start: false, __managedSources: [] });

    // A recorder that reads as running: this process, behind a fresh heartbeat.
    const token = "ab12cd34";
    fs.writeFileSync(path.join(L.root, "daemon.pid"), JSON.stringify({ pid: process.pid, token, startedMs: Date.now() }), { mode: 0o600 });
    const beat = () => fs.writeFileSync(path.join(L.root, "heartbeat.json"), JSON.stringify({ pid: process.pid, token, updatedMs: Date.now(), receiverListening: true, receiverPort: r.port }), { mode: 0o600 });

    const doctor = async (env: Record<string, string> = {}) => {
      beat();
      const out: string[] = [];
      const ctx: CliContext = { L, env: { ...baseEnv, ...env }, registry: defaultRegistry(), io: { out: (s) => out.push(s), err: (s) => out.push(s) } };
      const code = await dispatch(["doctor"], ctx);
      return { code, text: out.join("\n") };
    };
    const failsWith = (d: { code: number; text: string }, row: RegExp, fix: RegExp) => {
      assert.notStrictEqual(d.code, EXIT.OK, d.text);
      assert.match(d.text, row, d.text);
      assert.match(d.text, fix, d.text);
    };

    await check("a healthy install: no failures, exit 0, low-level state only under --verbose", async () => {
      const d = await doctor();
      assert.strictEqual(d.code, EXIT.OK, d.text);
      assert.doesNotMatch(d.text, /FAIL/);
      assert.doesNotMatch(d.text, /identity:|compat:/);
      assert.match(d.text, /Details: +gman doctor --verbose/);
    });

    await check("an unreadable consent setting fails with a fix", async () => {
      failsWith(await doctor({ GMAN_ENABLE_CLOUD_FORWARDING: "maybe" }), /^  FAIL  cloud consent +the consent setting can't be read/m, /fix: check ownership and permissions under /);
    });

    await check("an unsafe installation id fails with a fix", async () => {
      fs.writeFileSync(identityJournalPath(L), "{}", { mode: 0o600 });
      try {
        failsWith(await doctor(), /^  FAIL  installation id +can't be read safely/m, /fix: check ownership and permissions under /);
      } finally {
        fs.rmSync(identityJournalPath(L));
      }
      assert.strictEqual((await doctor()).code, EXIT.OK, "and clears once fixed");
    });

    await check("an unreadable delivery target fails with a fix", async () => {
      setDeliveryTarget(L, { kind: "local" });
      fs.chmodSync(L.deliveryTargetPath, 0o644);
      try {
        failsWith(await doctor(), /^  FAIL  delivery +target config unreadable/m, /fix: gman delivery target local/);
      } finally {
        fs.chmodSync(L.deliveryTargetPath, 0o600);
      }
    });

    await check("a gateway that refuses this recorder's format fails with a fix, and the verdict drives the exit code", async () => {
      const gw = "https://gw.example.test";
      setDeliveryTarget(L, { kind: "external", id: gw });
      setForwarding(L, true);
      login(L, "gman_live_ABCDEFGH1234567890");
      const key = { origin: gw, recorderVersion: RECORDER_VERSION, own: { activity: defaultRegistry().default().activityContract, envelope: ENVELOPE_VERSION_SPOKEN, health: HEALTH_SCHEMA } };
      recordVerdicts(L, key, { activity: { verdict: "compatible" }, envelope: { verdict: "compatible" }, health: { verdict: "compatible" } }, Date.now());
      const okRun = await doctor();
      assert.strictEqual(okRun.code, EXIT.OK, okRun.text);
      recordVerdicts(L, key, { activity: { verdict: "incompatible", code: "activity_contract_unsupported" } }, Date.now());
      const bad = await doctor();
      failsWith(bad, /^  FAIL  gateway +https:\/\/gw\.example\.test doesn't accept this recorder's activity format .*\(activity_contract_unsupported\)/m, /fix: update the recorder: npx -y @gman-ai\/recorder@latest init/);
      assert.match(bad.text, /^1 failure/m);
      setDeliveryTarget(L, { kind: "local" });
    });

    await check("a recorded Node that can't be used: doctor exits non-zero and says so", async () => {
      fs.chmodSync(L.runtimePath, 0o644);
      try {
        const d = await doctor();
        assert.notStrictEqual(d.code, EXIT.OK, d.text);
        assert.match(d.text, /node: +unavailable/);
      } finally {
        fs.chmodSync(L.runtimePath, 0o600);
      }
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\ndoctor-plain: ${passed} checks passed`);
};
