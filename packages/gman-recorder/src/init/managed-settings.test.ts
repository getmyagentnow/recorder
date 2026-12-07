// Every managed-settings source Claude Code reads is checked before init writes telemetry
// variables, and a source that exists but can't be read counts as "already configured".
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectManagedSources, findOtelConflicts, type ManagedSource } from "./claude-config.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-managed-"));
let n = 0;
const ok = (cond: unknown, msg: string) => {
  assert.ok(cond, msg);
  n++;
};
const conflicts = (managed: ManagedSource[]) => findOtelConflicts({ env: {}, userSettingsText: null, managed, ownedKeys: new Set() });
const ORG = JSON.stringify({ env: { OTEL_LOGS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.corp.example" } });
const PLAIN = JSON.stringify({ permissions: { deny: ["WebFetch"] } });

try {
  const dir = path.join(root, "ClaudeCode");
  const cfg = path.join(root, "home", ".claude");
  const prefs = path.join(root, "Managed Preferences");
  fs.mkdirSync(path.join(dir, "managed-settings.d"), { recursive: true });
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(path.join(prefs, "dev"), { recursive: true });
  const env = { HOME: path.join(root, "home") };
  const base = { platform: "linux" as const, env, dir };

  // Nothing managed: no sources with text, no conflicts.
  let s = collectManagedSources(base);
  ok(s.every((x) => x.text === null && !x.unreadable), "absent sources read as absent");
  ok(conflicts(s).length === 0, "no managed sources, no conflicts");

  // Drop-in folder (the case the old single-file check missed).
  fs.writeFileSync(path.join(dir, "managed-settings.d", "00-base.json"), PLAIN);
  fs.writeFileSync(path.join(dir, "managed-settings.d", "10-telemetry.json"), ORG);
  fs.writeFileSync(path.join(dir, "managed-settings.d", ".hidden.json"), ORG);
  fs.writeFileSync(path.join(dir, "managed-settings.d", "notes.txt"), ORG);
  s = collectManagedSources(base);
  ok(s.some((x) => x.label === "managed-settings.d/10-telemetry.json" && x.text === ORG), "drop-in json files are read");
  ok(!s.some((x) => /hidden|notes/.test(x.label)), "dotfiles and non-json files are not settings documents");
  const c = conflicts(s);
  ok(c.some((x) => x.key === "OTEL_EXPORTER_OTLP_ENDPOINT" && x.where === "managed-settings"), "a drop-in telemetry endpoint is a conflict");
  ok(!JSON.stringify(c).includes("collector.corp.example"), "only key names are reported, never values");
  fs.rmSync(path.join(dir, "managed-settings.d", "10-telemetry.json"));
  ok(conflicts(collectManagedSources(base)).length === 0, "a drop-in without telemetry keys is not a conflict");

  // Unparseable managed document: might configure telemetry, so it counts.
  fs.writeFileSync(path.join(dir, "managed-settings.d", "20-broken.json"), "{ not json");
  ok(conflicts(collectManagedSources(base)).some((x) => x.key === "(unparseable managed-settings.d/20-broken.json)"), "an unparseable managed document is a conflict");
  fs.rmSync(path.join(dir, "managed-settings.d", "20-broken.json"));

  // Server-pushed remote settings, plain or wrapped.
  fs.writeFileSync(path.join(cfg, "remote-settings.json"), ORG);
  ok(conflicts(collectManagedSources(base)).some((x) => x.key === "OTEL_LOGS_EXPORTER"), "remote-settings.json telemetry is a conflict");
  fs.writeFileSync(path.join(cfg, "remote-settings.json"), JSON.stringify({ settings: JSON.parse(ORG) }));
  ok(conflicts(collectManagedSources(base)).some((x) => x.key === "OTEL_LOGS_EXPORTER"), "a wrapped remote-settings document is checked too");
  fs.rmSync(path.join(cfg, "remote-settings.json"));

  // macOS managed preferences: device-level and per-user profiles, through the plist converter.
  const mac = { ...base, platform: "darwin" as const, prefsRoot: prefs, username: "dev" };
  fs.writeFileSync(path.join(prefs, "dev", "com.anthropic.claudecode.plist"), "binary plist stand-in");
  const seen: string[] = [];
  s = collectManagedSources({ ...mac, plistToJson: (p) => (seen.push(p), ORG) });
  ok(seen.length === 1 && seen[0].endsWith(path.join("dev", "com.anthropic.claudecode.plist")), "the per-user profile is converted");
  ok(conflicts(s).some((x) => x.key === "OTEL_EXPORTER_OTLP_ENDPOINT"), "telemetry in a managed profile is a conflict");
  s = collectManagedSources({ ...mac, plistToJson: () => { throw new Error("plutil failed"); } });
  ok(conflicts(s).some((x) => x.key.startsWith("(unreadable managed preferences")), "a profile that can't be converted counts as configured");
  ok(collectManagedSources({ ...base, prefsRoot: prefs, username: "dev" }).every((x) => !x.label.startsWith("managed preferences")), "profiles are only read on macOS");
  s = collectManagedSources({ ...mac, username: "../x", plistToJson: () => ORG });
  ok(!s.some((x) => x.label.includes("..")), "an unsafe username never builds a path");

  // A drop-in folder that exists but can't be listed counts as configured (skip when root).
  if (process.getuid?.() !== 0) {
    fs.chmodSync(path.join(dir, "managed-settings.d"), 0o000);
    try {
      ok(conflicts(collectManagedSources(base)).some((x) => x.key === "(unreadable managed-settings.d)"), "an unlistable drop-in folder is a conflict");
    } finally {
      fs.chmodSync(path.join(dir, "managed-settings.d"), 0o755);
    }
  }
  console.log(`managed-settings: ${n} checks passed`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
