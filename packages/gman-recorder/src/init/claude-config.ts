// Where Claude Code keeps its settings, and whether its telemetry is already
// pointed somewhere. Since Claude Code v2.1.282, telemetry export variables are
// ignored in project and local settings, so GMAN's OTel variables must live in
// the user settings file. That file is shared by every project on the machine,
// so before writing to it we check that nobody else already owns telemetry:
// an existing collector (the developer's or their company's) always wins.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseSettings } from "../settings/json-edit.ts";

/** Variables that turn telemetry on or decide where it goes or what it carries. */
const OTEL_KEY = /^(CLAUDE_CODE_ENABLE_TELEMETRY|CLAUDE_CODE_ENHANCED_TELEMETRY_BETA|ENABLE_ENHANCED_TELEMETRY_BETA|OTEL_(LOGS|METRICS|TRACES)_EXPORTER|OTEL_EXPORTER_OTLP(_[A-Z]+)?_(ENDPOINT|HEADERS|PROTOCOL|CERTIFICATE|CLIENT_KEY|CLIENT_CERTIFICATE|INSECURE)|BETA_TRACING_ENDPOINT)$/;

export function isOtelKey(k: string): boolean {
  return OTEL_KEY.test(k);
}

/** The Claude Code config dir: $CLAUDE_CONFIG_DIR if set, else ~/.claude. */
export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  const override = env.CLAUDE_CONFIG_DIR;
  if (override && path.isAbsolute(override)) return override;
  return path.join(env.HOME || os.homedir(), ".claude");
}

export function userSettingsPath(env: NodeJS.ProcessEnv): string {
  return path.join(claudeConfigDir(env), "settings.json");
}

/** Managed (organization) settings files Claude Code reads on this platform. */
export function managedSettingsPaths(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "darwin") return ["/Library/Application Support/ClaudeCode/managed-settings.json"];
  if (platform === "linux") return ["/etc/claude-code/managed-settings.json"];
  if (platform === "win32") return ["C:\\Program Files\\ClaudeCode\\managed-settings.json"];
  return [];
}

export interface OtelConflict {
  where: "shell" | "user-settings" | "managed-settings";
  key: string;
}

/**
 * Telemetry configuration GMAN does not own. `ownedFps` are the values GMAN
 * itself wrote to user settings (key → sha256), which are not conflicts.
 * Only key names are reported, never values.
 */
export function findOtelConflicts(input: {
  env: NodeJS.ProcessEnv;
  userSettingsText: string | null;
  managedTexts: (string | null)[];
  ownedKeys: ReadonlySet<string>;
}): OtelConflict[] {
  const out: OtelConflict[] = [];
  for (const k of Object.keys(input.env)) if (isOtelKey(k) && input.env[k] !== undefined && input.env[k] !== "") out.push({ where: "shell", key: k });
  const scan = (text: string | null, where: OtelConflict["where"], skipOwned: boolean) => {
    if (!text) return;
    let doc: any;
    try {
      doc = parseSettings(text);
    } catch {
      return; // an unreadable file can't be checked; the write path refuses it separately
    }
    const env = doc.env && typeof doc.env === "object" ? doc.env : {};
    for (const k of Object.keys(env)) if (isOtelKey(k) && !(skipOwned && input.ownedKeys.has(k))) out.push({ where, key: k });
    if (typeof doc.otelHeadersHelper === "string" && doc.otelHeadersHelper) out.push({ where, key: "otelHeadersHelper" });
  };
  scan(input.userSettingsText, "user-settings", true);
  for (const t of input.managedTexts) scan(t, "managed-settings", false);
  return out;
}

export function readIfExists(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
    throw e;
  }
}

/** `claude --version`, or null when Claude Code isn't on PATH. */
export function detectClaudeCode(env: NodeJS.ProcessEnv): string | null {
  try {
    const out = execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"], env });
    const m = /(\d+\.\d+\.\d+)/.exec(out);
    return m ? m[1] : out.trim() || null;
  } catch {
    return null;
  }
}

/** Compare dotted versions. */
export function versionAtLeast(v: string, min: string): boolean {
  const a = v.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}
