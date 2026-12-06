// Sink configuration: ~/.gman/sinks.json lists where finalized activities go,
// and ~/.gman/.env holds the secrets those sinks reference by name (Postgres
// connection strings). Both are 0600 files owned by the user under GMAN_HOME;
// reads refuse anything else. Without sinks.json, delivery is exactly what the
// delivery target says (one sink), as before.
import path from "node:path";
import { safeWriteFileAtomic } from "../settings/atomic-write.ts";
import { readOwnedFileIfExists } from "../runtime/secure-io.ts";
import { SCHEMA_NAME } from "../../../gman-hooks/src/delivery/sinks/postgres/migrations.ts";
import type { GmanLayout } from "../runtime/paths.ts";
import type { TargetConfig } from "./state.ts";

export class SinksConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SinksConfigError";
  }
}

export type SinkSpec =
  | { id: string; type: "file" }
  | { id: string; type: "gateway" }
  | { id: string; type: "postgres"; url_env: string; schema: string };

export interface SinksConfig {
  version: 1;
  /** The sink that owns delivery progress recorded before sinks.json existed. */
  legacy_sink?: string;
  sinks: SinkSpec[];
}

export const SINK_ID = /^[a-z][a-z0-9-]{0,31}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const MAX_ENV_BYTES = 64 * 1024;

export const sinksConfigPath = (L: GmanLayout) => path.join(L.root, "sinks.json");
export const envFilePath = (L: GmanLayout) => path.join(L.root, ".env");

/** Default env var name for a sink's connection string: GMAN_SINK_<ID>_URL. */
export const defaultUrlEnv = (id: string) => `GMAN_SINK_${id.toUpperCase().replace(/-/g, "_")}_URL`;

function validateSpec(x: any, seen: Set<string>): SinkSpec {
  if (!x || typeof x !== "object") throw new SinksConfigError("each sink must be an object");
  const id = x.id;
  if (typeof id !== "string" || !SINK_ID.test(id)) throw new SinksConfigError(`invalid sink id ${JSON.stringify(id)} (lowercase letters, digits and dashes, starting with a letter)`);
  if (seen.has(id)) throw new SinksConfigError(`duplicate sink id ${id}`);
  seen.add(id);
  if (x.type === "file") return { id, type: "file" };
  if (x.type === "gateway") return { id, type: "gateway" };
  if (x.type === "postgres") {
    if (typeof x.url_env !== "string" || !ENV_NAME.test(x.url_env)) throw new SinksConfigError(`sink ${id}: url_env must name an environment variable (A-Z, 0-9, _)`);
    const schema = x.schema ?? "gman";
    if (typeof schema !== "string" || !SCHEMA_NAME.test(schema)) throw new SinksConfigError(`sink ${id}: schema must be a plain lowercase identifier`);
    return { id, type: "postgres", url_env: x.url_env, schema };
  }
  throw new SinksConfigError(`sink ${id}: unknown type ${JSON.stringify(x.type)} (file, gateway or postgres)`);
}

export function validateSinksConfig(doc: any): SinksConfig {
  if (!doc || doc.version !== 1 || !Array.isArray(doc.sinks)) throw new SinksConfigError("sinks.json must be {\"version\": 1, \"sinks\": [...]}");
  const seen = new Set<string>();
  const sinks = doc.sinks.map((x: any) => validateSpec(x, seen));
  if (sinks.length === 0) throw new SinksConfigError("sinks.json lists no sinks");
  if (sinks.filter((s: SinkSpec) => s.type === "file").length > 1) throw new SinksConfigError("only one file sink is supported");
  if (sinks.filter((s: SinkSpec) => s.type === "gateway").length > 1) throw new SinksConfigError("only one gateway sink is supported");
  const legacy = doc.legacy_sink;
  if (legacy !== undefined && (typeof legacy !== "string" || !SINK_ID.test(legacy))) throw new SinksConfigError("legacy_sink must be a sink id");
  return { version: 1, ...(legacy !== undefined ? { legacy_sink: legacy } : {}), sinks };
}

/** The configured sinks, or null when sinks.json doesn't exist (single-sink mode). */
export function readSinksConfig(L: GmanLayout): SinksConfig | null {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(sinksConfigPath(L), L.root, 0o600);
  } catch (e: any) {
    throw new SinksConfigError(`sinks.json is unsafe or unreadable: ${e?.message ?? e}`);
  }
  if (raw == null) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new SinksConfigError("sinks.json is not valid JSON");
  }
  return validateSinksConfig(doc);
}

export function writeSinksConfig(L: GmanLayout, cfg: SinksConfig): void {
  const doc = validateSinksConfig(cfg);
  safeWriteFileAtomic(sinksConfigPath(L), JSON.stringify(doc, null, 2) + "\n", { mode: 0o600, requireExistingMode: 0o600, trustedRoot: L.root });
}

/** What sinks.json starts as: the one sink today's delivery target implies. */
export function seedFromTarget(target: TargetConfig): SinksConfig {
  const first: SinkSpec = target.kind === "external" ? { id: "cloud", type: "gateway" } : { id: "local", type: "file" };
  return { version: 1, legacy_sink: first.id, sinks: [first] };
}

// ---- ~/.gman/.env: Key=value lines, values single-line, no interpolation ----

export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!ENV_NAME.test(key)) continue;
    let value = line.slice(eq + 1);
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    out.set(key, value);
  }
  return out;
}

export function readEnvFile(L: GmanLayout): Map<string, string> {
  let raw: Buffer | null;
  try {
    raw = readOwnedFileIfExists(envFilePath(L), L.root, 0o600);
  } catch (e: any) {
    throw new SinksConfigError(`${envFilePath(L)} is unsafe or unreadable (it must be a 0600 file you own): ${e?.message ?? e}`);
  }
  if (raw == null) return new Map();
  if (raw.length > MAX_ENV_BYTES) throw new SinksConfigError(".env is too large");
  return parseEnvFile(raw.toString("utf8"));
}

/** Set (value) or remove (null) one key, keeping every other line as it was. */
export function updateEnvFile(L: GmanLayout, key: string, value: string | null): void {
  if (!ENV_NAME.test(key)) throw new SinksConfigError(`invalid variable name ${key}`);
  if (value !== null && /[\r\n\0]/.test(value)) throw new SinksConfigError("value must be a single line");
  let text = "";
  try {
    const raw = readOwnedFileIfExists(envFilePath(L), L.root, 0o600);
    text = raw ? raw.toString("utf8") : "";
  } catch (e: any) {
    throw new SinksConfigError(`${envFilePath(L)} is unsafe or unreadable: ${e?.message ?? e}`);
  }
  const lines = text.split("\n").filter((l, i, a) => !(i === a.length - 1 && l === ""));
  const kept = lines.filter((l) => {
    const eq = l.indexOf("=");
    return eq <= 0 || l.slice(0, eq).trim() !== key;
  });
  if (value !== null) kept.push(`${key}='${value}'`);
  const header = kept.some((l) => l.startsWith("#")) ? [] : ["# Secrets for GMAN recorder sinks. Keep this file 0600."];
  const body = [...header, ...kept];
  safeWriteFileAtomic(envFilePath(L), body.length ? body.join("\n") + "\n" : "", { mode: 0o600, requireExistingMode: 0o600, trustedRoot: L.root });
}
