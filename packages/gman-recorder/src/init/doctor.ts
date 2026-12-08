// `gman doctor` checks for an install made by `gman init`. Each check reports
// what it saw; every failure carries the exact command that fixes it. The
// command exits non-zero when any check fails, so scripts can rely on it.
import fs from "node:fs";
import path from "node:path";
import type { GmanLayout } from "../runtime/paths.ts";
import type { InitRecord } from "../runtime/manifest.ts";
import { LOCKED_HOOK_EVENTS } from "../../../gman-hooks/src/install/settings.ts";
import { readTelemetryOutcomes } from "../../../gman-hooks/src/capture/receiver-outcomes.ts";
import { hookCommand, otelUserEnv, autostartMarker } from "./init.ts";
import { stableLauncherPath } from "../lifecycle/promote.ts";
import { hookCommands, parseSettings } from "../settings/json-edit.ts";
import { daemonState } from "../daemon/control.ts";
import { readReceiverPort } from "../runtime/receiver-config.ts";
import { readAcceptedSecrets, readTraffic } from "../settings/rotation-adapters.ts";
import { readDeliveryTarget } from "../delivery/state.ts";
import { resolveCredential } from "../auth/credentials.ts";
import { resolveForwarding } from "../consent/forwarding.ts";
import { captureRootSafe } from "../delivery/bridge.ts";
import { findOtelConflicts, collectManagedSources, readIfExists, type ManagedSource } from "./claude-config.ts";
import { listSessions } from "./viewer.ts";
import { sinkRows, sinkFix } from "../delivery/sinks-status.ts";
import { repoKeyChecks } from "./repo-key-check.ts";

export interface Check {
  /** "info" rows state a setting; they are never a problem. */
  status: "ok" | "warn" | "fail" | "info";
  /** Stable identity of the check. */
  label: string;
  /** What the row is called on screen, when that differs from the label. */
  name?: string;
  detail: string;
  fix?: string;
  /** Shown only with --verbose while it passes. */
  quiet?: boolean;
}


export const receiverGapsPath = (L: GmanLayout) => path.join(L.stateDir, "receiver-gaps.jsonl");

function readJson(p: string): any {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
const mtime = (p: string): number | null => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
};
const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

export function initChecks(L: GmanLayout, init: InitRecord, env: NodeJS.ProcessEnv, inv: string, managed: ManagedSource[] = collectManagedSources({ env })): Check[] {
  const out: Check[] = [];
  const launcher = stableLauncherPath(L);

  // Node the hooks name first.
  if (fs.existsSync(init.node_path)) out.push({ status: "ok", label: "node", detail: init.node_path, quiet: true });
  else out.push({ status: "warn", label: "node", detail: `${init.node_path} no longer exists; hooks fall back to \`node\` on PATH`, fix: `${inv} init (re-records the current Node)` });

  // Hooks present and current.
  const want = LOCKED_HOOK_EVENTS.map((e) => [e, hookCommand(init.node_path, launcher, e)] as const);
  const hookFiles = init.scope === "user" ? init.files.filter((f) => f.hooks.length) : init.projects.map((p) => ({ path: path.join(p, ".claude", "settings.local.json"), project: p }));
  for (const hf of hookFiles as { path: string; project?: string }[]) {
    let have: Map<string, string[]>;
    try {
      have = hookCommands(readIfExists(hf.path));
    } catch {
      out.push({ status: "fail", label: "hooks", detail: `${hf.path} is not valid JSON, so Claude Code ignores its hooks`, fix: `fix the JSON in ${hf.path}, then ${inv} init` });
      continue;
    }
    const missing = want.filter(([e, c]) => !(have.get(e) ?? []).includes(c)).map(([e]) => e);
    const where = hf.project ?? "user settings";
    if (!missing.length) out.push({ status: "ok", label: "hooks", detail: `all ${LOCKED_HOOK_EVENTS.length} in ${hf.path}` });
    else out.push({ status: "fail", label: "hooks", detail: `${missing.length} missing or outdated in ${hf.path} (${missing.join(", ")})`, fix: hf.project ? `cd ${shq(where)} && ${inv} init` : `${inv} init --user` });
  }

  // Telemetry configuration.
  const userFile = init.files.find((f) => Object.keys(f.env).length);
  if (init.otel.state === "skipped") {
    out.push({ status: "warn", label: "telemetry", name: "telemetry settings", detail: `not configured by GMAN: ${init.otel.reason}. Tool calls are still captured from hooks; model, token and cost data are not` });
  } else if (!userFile) {
    out.push({ status: "fail", label: "telemetry", name: "telemetry settings", detail: "the install record has no telemetry settings", fix: `${inv} init` });
  } else {
    let doc: any = {};
    try {
      doc = parseSettings(readIfExists(userFile.path));
    } catch {
      /* reported below as missing */
    }
    const port = readReceiverPort(L);
    let expected: Record<string, string> | null = null;
    try {
      expected = port ? otelUserEnv(port, readAcceptedSecrets(L)[0]) : null;
    } catch {
      expected = null;
    }
    const wrong = expected ? Object.entries(expected).filter(([k, v]) => doc?.env?.[k] !== v).map(([k]) => k) : ["(receiver config unreadable)"];
    if (!wrong.length) out.push({ status: "ok", label: "telemetry", name: "telemetry settings", detail: `Claude Code sends its logs to the recorder on 127.0.0.1:${port} (set in ${userFile.path})`, quiet: true });
    else out.push({ status: "fail", label: "telemetry", name: "telemetry settings", detail: `${wrong.join(", ")} missing or changed in ${userFile.path}`, fix: `${inv} init` });
    const conflicts = findOtelConflicts({ env, userSettingsText: null, managed, ownedKeys: new Set() });
    if (conflicts.length) out.push({ status: "fail", label: "telemetry", name: "telemetry settings", detail: `also set elsewhere and those take precedence: ${conflicts.map((c) => `${c.key} (${c.where})`).join(", ")}`, fix: "unset those variables in your shell, or ask your admin about the managed settings; then start a new Claude Code session" });
  }

  // Proxies: Claude Code may route its telemetry export through HTTPS_PROXY.
  const proxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  const noProxy = (env.NO_PROXY ?? env.no_proxy ?? "").split(/[ ,]/);
  if (proxy && !noProxy.some((h) => h === "127.0.0.1" || h === "localhost" || h === "*")) {
    out.push({ status: "warn", label: "proxy", detail: "a proxy is set and NO_PROXY doesn't exclude 127.0.0.1", fix: "add 127.0.0.1 to NO_PROXY (for example: export NO_PROXY=127.0.0.1,localhost,$NO_PROXY)" });
  }

  // Recorder process.
  const d = daemonState(L);
  if (d.state === "running") out.push({ status: "ok", label: "recorder", detail: `running (pid ${d.pid}, port ${d.receiverPort})` });
  else if (d.state === "authority_unsafe") out.push({ status: "fail", label: "recorder", detail: `state files look unsafe (${d.error})`, fix: `check ownership and permissions under ${L.root}` });
  else out.push({ status: "fail", label: "recorder", detail: d.state === "degraded" ? `degraded (${d.reason})` : "not running; hooks keep recording, but telemetry sent now is lost", fix: `${inv} start (it also starts by itself on the next Claude Code hook)` });

  // Hooks that fired while the receiver was down.
  try {
    const lines = fs.readFileSync(receiverGapsPath(L), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const startedMs = d.state === "running" ? (readJson(path.join(L.root, "daemon.pid"))?.startedMs ?? mtime(path.join(L.root, "daemon.pid"))) : null;
    const recent = lines.filter((g) => typeof g.at_ms === "number" && (startedMs == null || g.at_ms >= startedMs - 24 * 3600 * 1000));
    if (recent.length) {
      // From the dead recorder's last heartbeat (or, without one, the first hook
      // that noticed) to the current recorder's start, or still open.
      const starts = recent.map((g) => (typeof g.last_alive_ms === "number" && g.last_alive_ms <= g.at_ms ? { ms: g.last_alive_ms, what: "last seen alive" } : { ms: g.at_ms, what: "first noticed" }));
      const start = starts.reduce((a, b) => (b.ms < a.ms ? b : a));
      const lastSeen = Math.max(...recent.map((g) => g.at_ms));
      const until = startedMs != null && startedMs >= lastSeen ? `and ${iso(startedMs)} (restart)` : "and now (still down)";
      out.push({ status: d.state === "running" ? "warn" : "fail", label: "gaps", name: "downtime", detail: `the recorder was down while Claude Code was running, at some point between ${iso(start.ms)} (${start.what}) ${until}; ${recent.length} restart attempt(s). Telemetry from that window was not captured, hook records were`, ...(d.state === "running" ? {} : { fix: `${inv} start` }) });
    }
  } catch {
    /* no gaps recorded */
  }

  // Capture storage.
  if (!captureRootSafe(L)) out.push({ status: "fail", label: "journal", name: "local storage", detail: `${L.root} is missing or has unsafe ownership/permissions`, fix: `chmod 700 ${shq(L.root)}` });
  const jm = mtime(path.join(L.root, "journal", "records.log"));
  out.push(jm ? { status: "ok", label: "last event", name: "last record", detail: `${ago(jm)} (${iso(jm)})` } : { status: "warn", label: "last event", name: "last record", detail: "nothing yet; use Claude Code in an enrolled project" });
  const traffic = readTraffic(L);
  const lastOtlp = mtime(path.join(L.stateDir, "traffic.json"));
  if (init.otel.state === "user-settings") {
    if (traffic.watermark > 0 && lastOtlp) out.push({ status: "ok", label: "telemetry in", name: "Claude Code telemetry", detail: `arriving, last ${ago(lastOtlp)}` });
    else if (jm && d.state !== "running") out.push({ status: "warn", label: "telemetry in", name: "Claude Code telemetry", detail: "none received yet; telemetry can't arrive while the recorder is down (see recorder above)" });
    else if (jm) out.push({ status: "warn", label: "telemetry in", name: "Claude Code telemetry", detail: "hooks have recorded events but no telemetry has arrived yet", fix: "start a new Claude Code session (telemetry settings are read when a session starts), then check again" });
  }

  // Telemetry that arrived after its tool call was already finalized. It is kept in the
  // journal but not merged into the delivered record, so say so instead of hiding it.
  out.push(...lateTelemetryChecks(L.root, d.state === "running"));
  out.push(...repoKeyChecks(L.root, d.state === "running", env));

  // Telemetry the receiver refused for good, or told Claude Code to resend.
  out.push(...telemetryOutcomeChecks(L.root, Date.now(), inv));

  // Delivery.
  const worker = readJson(path.join(L.root, "worker-state.json"));
  let target;
  try {
    target = readDeliveryTarget(L);
  } catch (e) {
    out.push({ status: "fail", label: "delivery", detail: `target config unreadable (${e instanceof Error ? e.message : e})`, fix: `${inv} delivery target local` });
    return out;
  }
  // Several sinks: one line each, from local state (no network here).
  let rows: ReturnType<typeof sinkRows> = null;
  try {
    rows = sinkRows(L);
  } catch (e) {
    out.push({ status: "fail", label: "sinks", detail: `${e instanceof Error ? e.message : e}`, fix: `fix or remove ${path.join(L.root, "sinks.json")}` });
    return out;
  }
  if (rows) {
    for (const r of rows.rows) {
      const c = r.counts;
      const progress = c ? `${c.acked} written, ${c.pending} pending${c.evicted ? `, ${c.evicted} never written (aged out)` : ""}${c.quarantined ? `, ${c.quarantined} set aside` : ""}` : "nothing yet";
      if (r.paused) out.push({ status: "fail", label: `sink ${r.spec.id}`, detail: `paused (${r.paused}); ${r.detail}; ${progress}`, fix: sinkFix(inv, r.spec, r.paused) });
      else if (r.retrying) out.push({ status: "warn", label: `sink ${r.spec.id}`, detail: `retrying (${r.retrying.reason}, last try ${ago(r.retrying.atMs)}); ${r.detail}; ${progress}. Records wait and are written when it's reachable` });
      else out.push({ status: c?.evicted ? "warn" : "ok", label: `sink ${r.spec.id}`, detail: `${r.detail}; ${progress}` });
    }
  } else if (worker?.paused) {
    out.push({ status: "fail", label: "delivery", detail: `paused (${worker.pausedReason ?? "unknown"}); recorded activity is kept and waits`, fix: worker.pausedReason?.startsWith("credential_rejected") ? `${inv} auth login (enroll a valid key), then ${inv} delivery resume` : `${inv} delivery resume` });
  } else if (target.kind === "local" || target.kind === "loopback") {
    const n = listSessions(L).length;
    out.push({ status: "ok", label: "delivery", name: "sessions", detail: `${n} kept on this machine, in ${path.join(L.root, "sessions")}${worker?.delivered ? `; ${worker.delivered} activities written` : ""}` });
  } else {
    const cred = resolveCredential(L, env);
    const fwd = resolveForwarding(L, env);
    if (!fwd.enabled) out.push({ status: "fail", label: "delivery", detail: `cloud target ${target.id} configured but forwarding consent is off`, fix: `${inv} forwarding enable` });
    else if (!cred.present || !cred.valid) out.push({ status: "fail", label: "delivery", detail: "cloud target configured but no valid API key is enrolled", fix: `${inv} auth login (create a key at https://getmyagentnow.com/cockpit/dev/keys)` });
    else out.push({ status: "ok", label: "delivery", name: "cloud", detail: `on, ${target.id}${worker?.lastSuccessMs ? `, last delivery ${ago(worker.lastSuccessMs)}` : ", nothing sent yet"}` });
  }
  if (!fs.existsSync(autostartMarker(L))) out.push({ status: "warn", label: "autostart", detail: "the recorder won't start itself from hooks", fix: `${inv} init` });
  return out;
}

function shq(s: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Print the checks, one row each, with the fix under every problem. Returns the failure and warning counts. */
export function renderChecks(checks: Check[], io: { out: (s: string) => void }, opts: { verbose?: boolean; short?: (s: string) => string } = {}): { failed: number; warned: number } {
  const short = opts.short ?? ((s: string) => s);
  const mark = { ok: "ok  ", warn: "warn", fail: "FAIL", info: "    " } as const;
  const W = 22;
  for (const c of checks) {
    if (c.quiet && c.status === "ok" && !opts.verbose) continue;
    io.out(`  ${mark[c.status]}  ${(c.name ?? c.label).padEnd(W)} ${short(c.detail)}`);
    if (c.fix && c.status !== "ok" && c.status !== "info") io.out(`        ${"".padEnd(W)} fix: ${c.fix}`);
  }
  return { failed: checks.filter((c) => c.status === "fail").length, warned: checks.filter((c) => c.status === "warn").length };
}

/** Which projects this install records. */
export function scopeCheck(init: InitRecord): Check {
  if (init.scope === "user") return { status: "info", label: "scope", detail: "every project (hooks in your user settings)" };
  return { status: "info", label: "scope", detail: init.projects.length === 1 ? `this project only (${init.projects[0]})` : `${init.projects.length} projects: ${init.projects.join(", ")}` };
}

const LOST_WHY: Record<string, string> = {
  too_large: "request over the receiver's limit (4 MiB compressed, 32 MiB uncompressed)",
  bad_gzip: "corrupt gzip body",
  unreadable: "a large body that wasn't OTLP JSON",
  record_too_large: "single record larger than a journal frame (about 250 KiB)",
};

/** Lines for telemetry lost at the receiver (always shown) and resends asked for in the last day. */
/**
 * Telemetry that reached the recorder after its tool call was finalized: counted by the
 * running daemon (heartbeat), kept in the journal, but not merged into the delivered record.
 * The count is per recorder run, so it is only reported while that run is alive.
 */
export function lateTelemetryChecks(root: string, running: boolean): Check[] {
  if (!running) return [];
  const late = readJson(path.join(root, "heartbeat.json"))?.lateObservedByDaemon;
  if (typeof late !== "number" || late <= 0) return [];
  return [{ status: "warn", label: "late telemetry", detail: `${late} telemetry record(s) arrived after their tool call was finalized and were not merged into it (this recorder run); those calls show hook evidence only`, fix: "if this keeps growing, check that nothing overrides OTEL_LOGS_EXPORT_INTERVAL for Claude Code" }];
}

export function telemetryOutcomeChecks(root: string, now: number, inv = "gman"): Check[] {
  const t = readTelemetryOutcomes(root);
  const out: Check[] = [];
  const lost = Object.entries(t.lost);
  if (lost.length) {
    const requests = lost.reduce((n, [, c]) => n + c.requests, 0);
    const records = lost.reduce((n, [, c]) => n + c.records, 0);
    const first = Math.min(...lost.map(([, c]) => c.first_ms));
    const last = Math.max(...lost.map(([, c]) => c.last_ms));
    const why = lost.map(([k, c]) => `${LOST_WHY[k.split(":")[1]] ?? k} ×${c.requests}`).join("; ");
    out.push({
      status: "warn",
      label: "telemetry lost",
      detail: `${requests} request(s)${records ? `, ${records} record(s)` : ""} refused since ${iso(first)}, last ${ago(last)}: ${why}. Hook records for that time are unaffected`,
      fix: "if this count keeps growing, report it with this output",
    });
  }
  const recent = Object.entries(t.retried).filter(([, c]) => now - c.last_ms < 24 * 3600_000);
  if (recent.length) {
    const n = recent.reduce((a, [, c]) => a + c.requests, 0);
    const busy = recent.every(([k]) => k.endsWith(":journal_busy"));
    out.push({
      status: "warn",
      label: "telemetry retried",
      name: "telemetry resent",
      detail: `${n} request(s) told to resend since ${iso(Math.min(...recent.map(([, c]) => c.first_ms)))} because the journal was ${busy ? "busy" : "failing to write"}; Claude Code resends, but gives up after several tries`,
      fix: busy ? `usually transient; if it persists, run \`${inv} restart\`` : `check free disk space and permissions under ${root}`,
    });
  }
  return out;
}
