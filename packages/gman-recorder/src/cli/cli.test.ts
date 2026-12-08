// CLI dispatch + adapter registry proofs: verb routing,
// exit codes, capture/delivery reported separately, and no secret in any output.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { ensureLayout, layout as layoutOf, type GmanLayout } from "../runtime/paths.ts";
import { AdapterRegistry, defaultRegistry, CLAUDE_CODE_ADAPTER, ACTIVITY_CONTRACT } from "../adapter/registry.ts";
import { RECORDER_VERSION, versionReport } from "./version.ts";
import { dispatch, EXIT, type CliContext, type CliIO } from "./dispatch.ts";
import { parseCommand, isParseError } from "./parse.ts";
import { login } from "../auth/credentials.ts";
import { setForwarding } from "../consent/forwarding.ts";
import { setDeliveryTarget } from "../delivery/state.ts";
import { withWriterLock } from "../runtime/lock.ts";
import { installRecorder } from "../lifecycle/compose.ts";
import { recoverSettingsInstall } from "../lifecycle/settings-install.ts";

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const KEY = "gman_live_ABCDEFGH1234567890";
const env = (o: Record<string, string> = {}) => o as unknown as NodeJS.ProcessEnv;
const pick = (o: any, keys: string[]) => keys.map((k) => o[k]);

function makeCtx(L: GmanLayout, io: Partial<CliIO> = {}, extra: Partial<CliContext> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const cio: CliIO = { out: (s) => out.push(s), err: (s) => err.push(s), ...io };
  const ctx: CliContext = { L, env: env(), registry: defaultRegistry(), io: cio, ...extra };
  return { ctx, out, err, all: () => [...out, ...err].join("\n") };
}

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-cli-"));
  let n = 0;
  const freshEnv = (): GmanLayout => {
    const parent = path.join(tmp, `e${n++}`);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    return ensureLayout(path.join(parent, ".gman"));
  };
  try {
    // ---------- adapter registry ----------
    await check("registry: Claude Code is the default; an unknown adapter is non-fatal", () => {
      const r = defaultRegistry();
      assert.strictEqual(r.default().id, "claude-code");
      const ok = r.resolve("claude-code");
      assert.ok(ok.supported && ok.adapter.activityContract === ACTIVITY_CONTRACT);
      const bad = r.resolve("cursor");
      assert.ok(!bad.supported && /unsupported/.test((bad as any).reason)); // non-fatal, no throw
      assert.throws(() => new AdapterRegistry().default(), /no default adapter/);
      const dup = new AdapterRegistry();
      dup.register(CLAUDE_CODE_ADAPTER);
      assert.throws(() => dup.register(CLAUDE_CODE_ADAPTER), /already registered/);
    });

    await check("version report: recorder / adapter / activity / gateway-compat", () => {
      const rep = versionReport(defaultRegistry());
      assert.strictEqual(rep.adapter, "claude-code/observed-2.1.167");
      assert.strictEqual(rep.activity_contract, ACTIVITY_CONTRACT);
      // Without a layout there is no verdict evidence — typed unknown, never a guess.
      assert.strictEqual(rep.gateway_compat, "unknown (no compat evidence)");
    });

    // ---------- pure parser ----------
    await check("parser: exact grammar + flag cardinality + plan (mutatesState / stdinMode)", () => {
      const p = parseCommand;
      assert.strictEqual((p(["version"]) as any).op, "version");
      assert.ok(isParseError(p(["version", "--json", "--json"])), "duplicate --json rejected");
      assert.ok(isParseError(p(["status", "--json", "--json"])));
      assert.ok(isParseError(p(["doctor", "extra"])));
      assert.ok(isParseError(p(["frobnicate"])));
      assert.ok(isParseError(p(["help", "extra"])), "help rejects trailing args");
      assert.ok(isParseError(p(["install", "unexpected"])), "install rejects trailing args");
      assert.ok(isParseError(p(["start", "unexpected"])), "start rejects unknown args");
      assert.ok(isParseError(p(["uninstall", "--purge", "--purge"])), "duplicate --purge rejected");
      assert.strictEqual((p(["help"]) as any).helpExitOk, true);
      // login: --stdin → required + mutating; bare → prompt; duplicate --stdin rejected
      assert.deepStrictEqual(pick(p(["auth", "login", "--stdin"]), ["op", "stdinMode", "mutatesState"]), ["auth-login", "required", true]);
      assert.strictEqual((p(["auth", "login"]) as any).stdinMode, "prompt");
      assert.ok(isParseError(p(["auth", "login", "--stdin", "--stdin"])));
      // read-only + logout never ensureLayout(); forwarding set mutates; lifecycle pending
      assert.strictEqual((p(["auth", "status"]) as any).mutatesState, false);
      assert.strictEqual((p(["auth", "logout"]) as any).mutatesState, false);
      assert.strictEqual((p(["status"]) as any).mutatesState, false);
      assert.deepStrictEqual(pick(p(["forwarding", "enable"]), ["op", "mutatesState"]), ["forwarding-set", true]);
      // install mutates (ensureLayout); uninstall removes-if-present (no ensureLayout)
      assert.deepStrictEqual(pick(p(["install"]), ["op", "mutatesState"]), ["install", true]);
      assert.deepStrictEqual(pick(p(["uninstall", "--purge"]), ["op", "mutatesState", "purge"]), ["uninstall", false, true]);
      assert.deepStrictEqual(pick(p(["start", "--foreground"]), ["op", "foreground"]), ["start", true]);
      assert.deepStrictEqual(pick(p(["rotate-secret", "--finalize"]), ["op", "rotateMode"]), ["rotate-secret", "finalize"]);
      assert.ok(isParseError(p(["rotate-secret", "--finalize", "--status"])), "rotate flags are exclusive");
      assert.ok(isParseError(p(["__daemon", "NOT-HEX"])), "__daemon requires a hex nonce");
    });

    // ---------- dispatch: version ----------
    await check("version verb: text + --json, exit 0", async () => {
      const L = freshEnv();
      let t = makeCtx(L);
      assert.strictEqual(await dispatch(["version"], t.ctx), EXIT.OK);
      assert.ok(t.out.some((l) => l.includes("claude-code/observed-2.1.167")));
      t = makeCtx(L);
      assert.strictEqual(await dispatch(["version", "--json"], t.ctx), EXIT.OK);
      assert.strictEqual(JSON.parse(t.out[0]).activity_contract, ACTIVITY_CONTRACT);
    });

    // ---------- dispatch: auth ----------
    await check("auth login --stdin enrolls; status masks; logout removes; no key in output", async () => {
      const L = freshEnv();
      let t = makeCtx(L, { stdin: KEY + "\n", isStdinTTY: false });
      assert.strictEqual(await dispatch(["auth", "login", "--stdin"], t.ctx), EXIT.OK);
      t = makeCtx(L);
      assert.strictEqual(await dispatch(["auth", "status"], t.ctx), EXIT.OK);
      assert.ok(t.out.some((l) => l.startsWith("credential: file")));
      // full transcript of auth login + status must not contain the raw key
      const t2 = makeCtx(L, { stdin: KEY + "\n" });
      await dispatch(["auth", "login", "--stdin"], t2.ctx);
      await dispatch(["auth", "status"], t2.ctx);
      assert.ok(!t2.all().includes(KEY), "raw key never appears in CLI output");
      const t3 = makeCtx(L);
      assert.strictEqual(await dispatch(["auth", "logout"], t3.ctx), EXIT.OK);
      assert.ok(t3.out.some((l) => /removed/.test(l)));
    });

    await check("auth login --stdin with a bad key → exit 1 (error), nothing enrolled", async () => {
      const L = freshEnv();
      const t = makeCtx(L, { stdin: "short\n" });
      assert.strictEqual(await dispatch(["auth", "login", "--stdin"], t.ctx), EXIT.ERROR);
      assert.ok(!fs.existsSync(L.credentialsPath));
    });

    await check("auth login without --stdin or a TTY prompt → usage error (exit 2)", async () => {
      const L = freshEnv();
      const t = makeCtx(L);
      assert.strictEqual(await dispatch(["auth", "login"], t.ctx), EXIT.USAGE);
      assert.ok(t.err.some((l) => /--stdin/.test(l)));
    });

    // ---------- dispatch: forwarding ----------
    await check("forwarding enable/disable/status, exit 0", async () => {
      const L = freshEnv();
      let t = makeCtx(L);
      assert.strictEqual(await dispatch(["forwarding", "enable"], t.ctx), EXIT.OK);
      assert.ok(t.out.some((l) => /enabled/.test(l)));
      t = makeCtx(L);
      assert.strictEqual(await dispatch(["forwarding", "status"], t.ctx), EXIT.OK);
      assert.ok(t.out.some((l) => /enabled/.test(l)));
    });

    // ---------- dispatch: status ----------
    await check("status: capture + delivery reported separately (default → local)", async () => {
      const L = freshEnv();
      const t = makeCtx(L);
      assert.strictEqual(await dispatch(["status"], t.ctx), EXIT.OK);
      assert.ok(t.out.some((l) => l.startsWith("capture:")) && t.out.some((l) => /delivery: local/.test(l)));
    });

    await check("status: external target + consent + credential → ready; --json separates capture/delivery", async () => {
      const L = freshEnv();
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example.com" });
      setForwarding(L, true);
      login(L, KEY);
      const t = makeCtx(L);
      assert.strictEqual(await dispatch(["status", "--json"], t.ctx), EXIT.OK);
      const st = JSON.parse(t.out[0]);
      assert.strictEqual(st.delivery.state, "ready");
      assert.strictEqual(st.delivery.target.id, "https://gw.example.com");
      assert.ok("capture" in st && "delivery" in st, "capture and delivery are separate");
      assert.ok(!t.all().includes(KEY));
    });

    await check("status: external target without consent → paused (target retained), capture independent", async () => {
      const L = freshEnv();
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example.com" });
      login(L, KEY); // consent stays off
      const t = makeCtx(L);
      await dispatch(["status"], t.ctx);
      assert.ok(t.out.some((l) => /delivery: paused \(consent_disabled\) -> https:\/\/gw.example.com/.test(l)));
    });

    // ---------- dispatch: doctor ----------
    await check("doctor: prints adapter/node/launcher/credential/forwarding/delivery; exit 0; no secret", async () => {
      const L = freshEnv();
      login(L, KEY);
      const t = makeCtx(L);
      assert.strictEqual(await dispatch(["doctor"], t.ctx), EXIT.OK);
      const text = t.all();
      assert.ok(/adapter:\s+claude-code/.test(text));
      assert.ok(/credential: file/.test(text));
      assert.ok(/launcher:\s+not installed/.test(text)); // no managed runtime in this env
      assert.ok(!text.includes(KEY), "no secret in doctor output");
    });

    // ---------- install / uninstall composition ----------
    const makeRepo = () => {
      const repo = path.join(tmp, `repo${n++}`);
      fs.mkdirSync(repo, { recursive: true });
      const git = (a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
      git(["init", "-q", "-b", "trunk"]);
      git(["config", "user.email", "t@t"]);
      git(["config", "user.name", "t"]);
      const emptyExcludes = path.join(repo, ".git", "empty-excludes");
      fs.writeFileSync(emptyExcludes, "");
      git(["config", "core.excludesFile", emptyExcludes]); // hermetic: ignore the user's global gitignore
      fs.writeFileSync(path.join(repo, "README.md"), "x\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "init"]);
      return repo;
    };
    const makeArtifact = () => {
      const p = path.join(tmp, `artifact${n++}.js`);
      fs.writeFileSync(p, `#!/usr/bin/env node\nif (process.argv[2] === "version") console.log(JSON.stringify({ recorder: "${RECORDER_VERSION}" }));\n`, { mode: 0o755 });
      return p;
    };

    await check("install composes runtime + settings; uninstall refuses a foreign repo, then removes cleanly", async () => {
      const L = freshEnv();
      const repo = makeRepo();
      const artifact = makeArtifact();
      let t = makeCtx(L, {}, { cwd: repo, selfArtifact: artifact });
      assert.strictEqual(await dispatch(["install"], t.ctx), EXIT.OK, t.all());
      assert.ok(t.out.some((l) => l.includes(`installed ${RECORDER_VERSION} `)));
      assert.ok(t.out.some((l) => /not running/.test(l)), "install does not claim a running capture");
      const local = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
      const secret = (local.env.OTEL_EXPORTER_OTLP_HEADERS as string).split("=")[1];
      assert.ok(!t.all().includes(secret), "generated secret never printed");
      assert.ok(fs.existsSync(path.join(L.binDir, "current")), "runtime installed");

      // uninstall from a different repo → canonical-path refusal, nothing removed
      const other = makeRepo();
      t = makeCtx(L, {}, { cwd: other, selfArtifact: artifact });
      assert.strictEqual(await dispatch(["uninstall"], t.ctx), EXIT.ERROR);
      assert.ok(t.err.some((l) => /does not match the canonical/.test(l)));
      assert.ok(fs.existsSync(path.join(L.binDir, "current")), "runtime intact after refused uninstall");

      // uninstall from the enrolled repo → settings + runtime removed, evidence preserved
      t = makeCtx(L, {}, { cwd: repo, selfArtifact: artifact });
      assert.strictEqual(await dispatch(["uninstall"], t.ctx), EXIT.OK, t.all());
      assert.ok(!JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8")).env?.OTEL_EXPORTER_OTLP_HEADERS, "header removed");
      assert.ok(!fs.existsSync(L.binDir), "managed bin removed");
      assert.ok(fs.existsSync(L.journalDir), "evidence preserved without --purge");
    });

    await check("one writer lock covers the composed operation — a concurrent command is excluded", async () => {
      const L = freshEnv();
      const repo = makeRepo();
      const artifact = makeArtifact();
      // While a (simulated) composed operation holds the writer lock, a second
      // install/uninstall cannot enter — it can never observe or roll back the
      // first process's live settings journal.
      await withWriterLock(L.lockFile, async () => {
        let t = makeCtx(L, {}, { cwd: repo, selfArtifact: artifact });
        assert.notStrictEqual(await dispatch(["install"], t.ctx), EXIT.OK, "concurrent install excluded");
        assert.ok(t.err.some((l) => /lock/.test(l)), "reported as a held lock");
        t = makeCtx(L, {}, { cwd: repo, selfArtifact: artifact });
        assert.notStrictEqual(await dispatch(["uninstall"], t.ctx), EXIT.OK, "concurrent uninstall excluded");
      });
      // once released, the same command succeeds
      const t = makeCtx(L, {}, { cwd: repo, selfArtifact: artifact });
      assert.strictEqual(await dispatch(["install"], t.ctx), EXIT.OK, t.all());
    });

    await check("regression: reinstall preserves the enrolled secret (never rotates behind the receiver)", async () => {
      const L = freshEnv();
      const repo = makeRepo();
      const artifact = makeArtifact();
      const secretOf = () => (JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8")).env.OTEL_EXPORTER_OTLP_HEADERS as string).split("=").slice(1).join("=");
      let t = makeCtx(L, {}, { cwd: repo, selfArtifact: artifact });
      assert.strictEqual(await dispatch(["install"], t.ctx), EXIT.OK, t.all());
      const first = secretOf();
      t = makeCtx(L, {}, { cwd: repo, selfArtifact: artifact });
      assert.strictEqual(await dispatch(["install"], t.ctx), EXIT.OK, t.all());
      assert.strictEqual(secretOf(), first, "reinstall did NOT rotate the header secret");
      const receiver = JSON.parse(fs.readFileSync(path.join(L.stateDir, "otlp-secret.json"), "utf8"));
      assert.strictEqual(receiver.secret, first, "receiver slot store still matches the header");
    });

    await check("install failure in a non-repo cwd compensates a fresh runtime install", async () => {
      const L = freshEnv();
      const notRepo = path.join(tmp, `plain${n++}`);
      fs.mkdirSync(notRepo, { recursive: true });
      const t = makeCtx(L, {}, { cwd: notRepo, selfArtifact: makeArtifact() });
      const code = await dispatch(["install"], t.ctx);
      assert.notStrictEqual(code, EXIT.OK);
      assert.ok(!fs.existsSync(path.join(L.binDir, "current")), "fresh runtime rolled back when settings enrollment failed");
    });

    await check("durability-unknown (no artifacts left) still blocks compensation — absence is not proof", async () => {
      const L = freshEnv();
      const repo = makeRepo();
      // terminal fsync fails after the journal/backups were removed: settings are
      // Committed yet no artifacts remain. Compensation must still not run.
      await assert.rejects(
        installRecorder({ L, adapter: defaultRegistry().default(), cwd: repo, artifactPath: makeArtifact(), version: RECORDER_VERSION, __failTerminalFsyncSettings: true }),
        /requires recovery/
      );
      assert.ok(!fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "no journal remains (the trap)");
      assert.ok(fs.existsSync(path.join(L.binDir, "current")), "runtime RETAINED — committed settings not orphaned under live hooks");
      const local = JSON.parse(fs.readFileSync(path.join(repo, ".claude", "settings.local.json"), "utf8"));
      assert.ok(local.env.OTEL_EXPORTER_OTLP_HEADERS, "settings actually committed while the typed error surfaced");
    });

    await check("compensation never destroys unresolved settings recovery authority", async () => {
      const L = freshEnv();
      const repo = makeRepo();
      // Force the settings rollback itself to stop with its journal retained: a
      // concurrent user edit lands on 'local' right before its apply, so the CAS
      // refuses and the rollback classifies it as unknown drift.
      const localPath = path.join(repo, ".claude", "settings.local.json");
      await assert.rejects(
        installRecorder({
          L,
          adapter: defaultRegistry().default(),
          cwd: repo,
          artifactPath: makeArtifact(),
          version: RECORDER_VERSION,
          __beforeApplySettings: (key) => {
            if (key === "local" && !fs.existsSync(localPath)) fs.writeFileSync(localPath, JSON.stringify({ mine: true }) + "\n", { mode: 0o600 });
          },
        }),
        /requires recovery/
      );
      // the fresh runtime is retained (state holds the recovery evidence), and the
      // settings journal survives for manual recovery.
      assert.ok(fs.existsSync(path.join(L.binDir, "current")), "runtime kept while settings recovery is unresolved");
      assert.ok(fs.existsSync(path.join(L.stateDir, "settings-journal.json")), "settings journal retained");
      // once the user resolves the edit, recovery converges and a reinstall works.
      fs.unlinkSync(localPath);
      assert.strictEqual(recoverSettingsInstall(L, repo), "rolled_back");
      const t = makeCtx(L, {}, { cwd: repo, selfArtifact: makeArtifact() });
      assert.strictEqual(await dispatch(["install"], t.ctx), EXIT.OK, t.all());
    });

    // ---------- hook / pipeline delegation ----------
    await check("hook: captures a piped payload into the managed journal; fail-open everywhere", async () => {
      const L = freshEnv();
      const payload = JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", tool_name: "Bash" });
      let t = makeCtx(L, { stdinStream: Readable.from([Buffer.from(payload)]) });
      assert.strictEqual(await dispatch(["hook", "PostToolUse"], t.ctx), EXIT.OK);
      const journal = path.join(L.root, "journal", "records.log");
      assert.ok(fs.existsSync(journal), "journal received the record");
      assert.ok(fs.readFileSync(journal, "utf8").includes("PostToolUse"), "payload captured");
      assert.strictEqual(t.out.length, 0, "hook prints nothing to stdout");
      // uninstalled home: exit 0, nothing created
      const parent = path.join(tmp, `nh${n++}`);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const L2 = { ...L, root: path.join(parent, ".gman") } as typeof L;
      const t2 = makeCtx(layoutOf(path.join(parent, ".gman")), { stdinStream: Readable.from([Buffer.from(payload)]) });
      assert.strictEqual(await dispatch(["hook", "PostToolUse"], t2.ctx), EXIT.OK);
      assert.ok(!fs.existsSync(path.join(parent, ".gman")), "stray hook creates no state");
      // no stream at all (TTY case): still exit 0
      const t3 = makeCtx(L);
      assert.strictEqual(await dispatch(["hook", "SessionStart"], t3.ctx), EXIT.OK);
      void L2;
    });

    await check("pipeline: settles captured records (loopback ready); refuses when not installed (exit 3)", async () => {
      const L = freshEnv();
      const payload = JSON.stringify({ hook_event_name: "SessionStart", session_id: "p1", source: "startup" });
      let t = makeCtx(L, { stdinStream: Readable.from([Buffer.from(payload)]) });
      await dispatch(["hook", "SessionStart"], t.ctx);
      t = makeCtx(L);
      assert.strictEqual(await dispatch(["pipeline", "--once"], t.ctx), EXIT.OK, t.all());
      assert.ok(t.out.some((l) => /^pipeline: finalized \d+; delivery: ready -> loopback/.test(l)), t.all());
      // not installed → managed-runtime error, no home created
      const parent = path.join(tmp, `np${n++}`);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const t2 = makeCtx(layoutOf(path.join(parent, ".gman")));
      assert.strictEqual(await dispatch(["pipeline"], t2.ctx), EXIT.RUNTIME);
      assert.ok(!fs.existsSync(path.join(parent, ".gman")));
    });

    await check("pipeline: external target without consent reports a paused delivery; capture still settles", async () => {
      const L = freshEnv();
      setDeliveryTarget(L, { kind: "external", id: "https://gw.example.com" });
      login(L, KEY); // consent stays off
      const payload = JSON.stringify({ hook_event_name: "SessionStart", session_id: "p2", source: "startup" });
      let t = makeCtx(L, { stdinStream: Readable.from([Buffer.from(payload)]) });
      await dispatch(["hook", "SessionStart"], t.ctx);
      t = makeCtx(L);
      assert.strictEqual(await dispatch(["pipeline", "--once"], t.ctx), EXIT.OK);
      assert.ok(t.out.some((l) => /delivery: paused \(cloud_forwarding_disabled\)/.test(l)), t.all());
      assert.ok(!t.all().includes(KEY), "no secret in pipeline output");
    });

    // ---------- routing / exit codes ----------
    await check("routing: start on an uninstalled home refuses (3); stop is a clean no-op (0); unknown verb → usage (2)", async () => {
      const parent = path.join(tmp, `rt${n++}`);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const bare = layoutOf(path.join(parent, ".gman")); // NOT installed
      let t = makeCtx(bare);
      assert.strictEqual(await dispatch(["start"], t.ctx), EXIT.RUNTIME);
      assert.ok(t.err.some((l) => /missing or unsafe/.test(l)));
      assert.ok(!fs.existsSync(bare.root), "refused start created no state");
      t = makeCtx(bare);
      assert.strictEqual(await dispatch(["stop"], t.ctx), EXIT.OK);
      assert.ok(t.out.some((l) => /not running/.test(l)));
      assert.ok(!fs.existsSync(bare.root), "stop created no state");
      const L = freshEnv();
      t = makeCtx(L);
      assert.strictEqual(await dispatch(["frobnicate"], t.ctx), EXIT.USAGE);
      t = makeCtx(L);
      assert.strictEqual(await dispatch([], t.ctx), EXIT.USAGE); // no args → usage
      t = makeCtx(L);
      assert.strictEqual(await dispatch(["help"], t.ctx), EXIT.OK);
      // hidden __daemon verb refuses without a valid startup record
      t = makeCtx(L);
      assert.strictEqual(await dispatch(["__daemon", "abcdef"], t.ctx), EXIT.ERROR);
      assert.ok(t.err.some((l) => /no valid startup record/.test(l)));
    });

    console.log(`\ncli: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};
