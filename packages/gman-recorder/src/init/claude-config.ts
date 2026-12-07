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

/** The directory holding Claude Code's file-based managed (organization) settings. */
export function managedSettingsDir(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "linux") return "/etc/claude-code";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  return null;
}

/** One managed-settings source, already read. `text` null means absent. */
export interface ManagedSource {
  label: string;
  text: string | null;
  /** Present but could not be read or converted: treated as "telemetry may be configured". */
  unreadable?: boolean;
}

export interface ManagedSourceOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Overrides managedSettingsDir (tests). null skips the file-based sources. */
  dir?: string | null;
  /** macOS managed-preferences root (tests). */
  prefsRoot?: string;
  username?: string;
  /** Converts a plist to JSON text (macOS: plutil). */
  plistToJson?: (p: string) => string;
}

const PLIST = "com.anthropic.claudecode.plist";

function lstatState(p: string): "absent" | "present" | "unreadable" {
  try {
    fs.statSync(p);
    return "present";
  } catch (e: any) {
    return e?.code === "ENOENT" || e?.code === "ENOTDIR" ? "absent" : "unreadable";
  }
}

const plutilJson = (p: string): string => execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", p], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });

/**
 * Every managed-settings source Claude Code (2.1.337) reads: managed-settings.json, the
 * managed-settings.d drop-in folder, the macOS managed-preferences profiles (device and
 * per-user), and server-pushed remote-settings.json in the config dir. Missing any of
 * them could let init write over an organization's telemetry endpoint.
 */
export function collectManagedSources(o: ManagedSourceOptions = {}): ManagedSource[] {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const dir = o.dir !== undefined ? o.dir : managedSettingsDir(platform);
  const out: ManagedSource[] = [];
  const file = (p: string, label: string) => {
    try {
      out.push({ label, text: readIfExists(p) });
    } catch {
      out.push({ label, text: null, unreadable: true });
    }
  };
  if (dir) {
    file(path.join(dir, "managed-settings.json"), "managed-settings.json");
    const dropIn = path.join(dir, "managed-settings.d");
    try {
      for (const n of fs.readdirSync(dropIn).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort()) file(path.join(dropIn, n), `managed-settings.d/${n}`);
    } catch (e: any) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") out.push({ label: "managed-settings.d", text: null, unreadable: true });
    }
  }
  if (platform === "darwin") {
    const root = o.prefsRoot ?? "/Library/Managed Preferences";
    let user = o.username;
    if (user === undefined) {
      try {
        user = os.userInfo().username;
      } catch {
        user = "";
      }
    }
    const plists = [...(user && !/[/\x00-\x1f\x7f]/.test(user) && user !== "." && user !== ".." ? [path.join(root, user, PLIST)] : []), path.join(root, PLIST)];
    for (const p of plists) {
      const st = lstatState(p);
      if (st === "absent") continue;
      const label = `managed preferences ${p}`;
      if (st === "unreadable") {
        out.push({ label, text: null, unreadable: true });
        continue;
      }
      try {
        out.push({ label, text: (o.plistToJson ?? plutilJson)(p) });
      } catch {
        out.push({ label, text: null, unreadable: true });
      }
    }
  }
  file(path.join(claudeConfigDir(env), "remote-settings.json"), "remote-settings.json");
  return out;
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
  managed: readonly ManagedSource[];
  ownedKeys: ReadonlySet<string>;
}): OtelConflict[] {
  const out: OtelConflict[] = [];
  for (const k of Object.keys(input.env)) if (isOtelKey(k) && input.env[k] !== undefined && input.env[k] !== "") out.push({ where: "shell", key: k });
  const scan = (text: string | null, where: OtelConflict["where"], skipOwned: boolean, label?: string) => {
    if (!text) return;
    let doc: any;
    try {
      doc = parseSettings(text);
    } catch {
      // User settings: the write path refuses an unparseable file separately. A managed source
      // we can't parse might configure telemetry, so it counts as configured.
      if (where === "managed-settings") out.push({ where, key: `(unparseable ${label})` });
      return;
    }
    // remote-settings.json may wrap the settings document; check both shapes.
    for (const d of [doc, doc?.settings]) {
      if (!d || typeof d !== "object") continue;
      const env = d.env && typeof d.env === "object" ? d.env : {};
      for (const k of Object.keys(env)) if (isOtelKey(k) && !(skipOwned && input.ownedKeys.has(k))) out.push({ where, key: k });
      if (typeof d.otelHeadersHelper === "string" && d.otelHeadersHelper) out.push({ where, key: "otelHeadersHelper" });
    }
  };
  scan(input.userSettingsText, "user-settings", true);
  for (const m of input.managed) {
    if (m.unreadable) out.push({ where: "managed-settings", key: `(unreadable ${m.label})` });
    else scan(m.text, "managed-settings", false, m.label);
  }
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
