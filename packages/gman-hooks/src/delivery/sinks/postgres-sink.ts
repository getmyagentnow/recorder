// Postgres sink: writes finalized gman.activity.v1 records into a user's own
// database. One insert per batch, `on conflict (event_id) do nothing`, so a
// replayed record comes back as "duplicate" and is never stored twice.
//
// The connection string is a secret. It never appears in a result reason, a
// health detail, a log line or an exception this module rethrows: callers get
// typed reasons and describeUrl()'s user@host:port/db form only.

import postgres from "postgres";
import type { ActivityEnvelope, ActivitySink, SinkHealth, SinkResult } from "@gman-ai/activity-core";
import { MIGRATIONS, REQUIRED_VERSION, SCHEMA_NAME, bootstrap } from "./postgres/migrations";

export type Sql = postgres.Sql<Record<string, never>>;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** user@host:port/db — never the password or query parameters. */
export function describeUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return "(not a postgres URL)";
    const user = u.username ? `${decodeURIComponent(u.username)}@` : "";
    return `${user}${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname || "/"}`;
  } catch {
    return "(unparseable URL)";
  }
}

/** Parse and sanity-check a connection string. Returns a typed problem instead of throwing details. */
export function checkUrl(url: string): { ok: true } | { ok: false; reason: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: "not a URL; expected postgres://user:password@host:5432/database" };
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return { ok: false, reason: "must start with postgres:// or postgresql://" };
  if (!u.hostname) return { ok: false, reason: "missing host" };
  if (!u.pathname || u.pathname === "/") return { ok: false, reason: "missing database name" };
  return { ok: true };
}

/**
 * Open a client with the sink's defaults: one connection, no prepared
 * statements (works behind transaction poolers such as PgBouncer and the
 * Supabase pooler), and TLS required for non-loopback hosts unless the URL
 * says otherwise with sslmode.
 */
export function connect(url: string, extra: { connectTimeoutS?: number } = {}): Sql {
  const u = new URL(url);
  const ssl = u.searchParams.has("sslmode") || u.searchParams.has("ssl") ? undefined : LOOPBACK.has(u.hostname) ? false : ("require" as const);
  return postgres(url, {
    max: 1,
    prepare: false,
    idle_timeout: 60,
    connect_timeout: extra.connectTimeoutS ?? 10,
    ...(ssl === undefined ? {} : { ssl }),
    onnotice: () => {},
    connection: { application_name: "gman-recorder" },
  }) as unknown as Sql;
}

type Classified = { outcome: "retry" | "pause" | "split"; reason: string };

/** sqlstate / driver code → what the worker should do. Never uses the message text. */
export function classifyPgError(err: unknown): Classified {
  const code = typeof (err as any)?.code === "string" ? ((err as any).code as string) : "";
  if (code === "28P01" || code === "28000") return { outcome: "pause", reason: "postgres_auth_failed" };
  if (code === "3D000") return { outcome: "pause", reason: "postgres_database_missing" };
  if (code === "42501") return { outcome: "pause", reason: "postgres_permission_denied" };
  if (code === "42P01" || code === "3F000") return { outcome: "pause", reason: "postgres_schema_missing" };
  if (code === "42703") return { outcome: "pause", reason: "postgres_schema_outdated" };
  if (code.startsWith("22") || code.startsWith("23")) return { outcome: "split", reason: `postgres_rejected_${code}` };
  if (/^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_|ERR_TLS|ERR_SSL)/.test(code)) return { outcome: "pause", reason: "postgres_tls_failed" };
  if (code === "ENOTFOUND") return { outcome: "retry", reason: "postgres_host_not_found" };
  if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|CONNECT_TIMEOUT|CONNECTION_CLOSED|CONNECTION_ENDED|CONNECTION_DESTROYED)$/.test(code) || code.startsWith("08")) return { outcome: "retry", reason: "postgres_unreachable" };
  if (code.startsWith("53") || code.startsWith("57") || code === "40001" || code === "40P01") return { outcome: "retry", reason: `postgres_busy_${code}` };
  return { outcome: "retry", reason: code ? `postgres_error_${code.replace(/[^A-Za-z0-9_]/g, "").slice(0, 20)}` : "postgres_error" };
}

interface Row {
  event_id: string;
  session_id: string;
  activity_type: string;
  occurred_at: string | null;
  observed_at: string | null;
  sequence: number | null;
  schema_version: string;
  activity: unknown;
}

const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

function rowOf(e: ActivityEnvelope): Row | null {
  const a = e.activity as any;
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  if (typeof a.activity_type !== "string" || typeof a.schema_version !== "string") return null;
  if (typeof e.event_id !== "string" || !e.event_id || typeof e.session_id !== "string" || !e.session_id) return null;
  return {
    event_id: e.event_id,
    session_id: e.session_id,
    activity_type: a.activity_type,
    occurred_at: isTime(a.occurred_at) ? a.occurred_at : null,
    observed_at: isTime(a.observed_at) ? a.observed_at : null,
    sequence: Number.isSafeInteger(a.sequence) && a.sequence >= 0 && a.sequence <= 2147483647 ? a.sequence : null,
    schema_version: a.schema_version,
    activity: a,
  };
}

export interface PostgresSinkOptions {
  id: string;
  url: string;
  schema?: string;
  maxBatch?: number;
  /** Tests inject a client; production opens one lazily from `url`. */
  client?: Sql;
}

export class PostgresSink implements ActivitySink {
  readonly id: string;
  readonly maxBatch: number;
  private readonly schema: string;
  private client?: Sql;

  constructor(private readonly opts: PostgresSinkOptions) {
    this.id = opts.id;
    this.schema = opts.schema ?? "gman";
    if (!SCHEMA_NAME.test(this.schema)) throw new Error("invalid schema name");
    this.maxBatch = Math.max(1, Math.min(opts.maxBatch ?? 200, 1000));
    this.client = opts.client;
  }

  private sql(): Sql {
    if (!this.client) this.client = connect(this.opts.url);
    return this.client;
  }

  private insertText(): string {
    const t = `"${this.schema}".activities`;
    return `insert into ${t} (event_id, session_id, activity_type, occurred_at, observed_at, sequence, schema_version, activity)
select r->>'event_id', r->>'session_id', r->>'activity_type', (r->>'occurred_at')::timestamptz, (r->>'observed_at')::timestamptz, (r->>'sequence')::integer, r->>'schema_version', r->'activity'
from jsonb_array_elements($1::text::jsonb) as r
on conflict (event_id) do nothing
returning event_id`;
  }

  private async insert(rows: Row[]): Promise<SinkResult[]> {
    try {
      const inserted = await this.sql().unsafe(this.insertText(), [JSON.stringify(rows)]);
      const got = new Set(inserted.map((r: any) => r.event_id as string));
      return rows.map((r) => ({ event_id: r.event_id, outcome: got.has(r.event_id) ? "ack" : "duplicate", reason: got.has(r.event_id) ? "inserted" : "already_present" }));
    } catch (err) {
      const c = classifyPgError(err);
      const whole = c.outcome;
      if (whole !== "split") return rows.map((r) => ({ event_id: r.event_id, outcome: whole, reason: c.reason }));
      // One bad row fails the whole statement: halve until it's isolated.
      if (rows.length === 1) return [{ event_id: rows[0].event_id, outcome: "reject", reason: c.reason }];
      const mid = Math.ceil(rows.length / 2);
      const left = await this.insert(rows.slice(0, mid));
      if (left.some((r) => r.outcome === "pause")) return [...left, ...rows.slice(mid).map((r) => ({ event_id: r.event_id, outcome: "retry" as const, reason: "batch_interrupted" }))];
      return [...left, ...(await this.insert(rows.slice(mid)))];
    }
  }

  async deliver(batch: readonly ActivityEnvelope[]): Promise<SinkResult[]> {
    const out: SinkResult[] = [];
    const rows: Row[] = [];
    for (const e of batch) {
      const row = rowOf(e);
      if (row) rows.push(row);
      else out.push({ event_id: String(e?.event_id ?? ""), outcome: "reject", reason: "not_an_activity_record" });
    }
    if (rows.length) out.push(...(await this.insert(rows)));
    return out;
  }

  async health(): Promise<SinkHealth> {
    try {
      const v = await schemaVersion(this.sql(), this.schema);
      if (v === null) return { ok: false, detail: `schema "${this.schema}" not set up; run gman sinks migrate ${this.id}` };
      if (v < REQUIRED_VERSION) return { ok: false, detail: `schema "${this.schema}" is at version ${v}, needs ${REQUIRED_VERSION}; run gman sinks migrate ${this.id}` };
      return { ok: true, detail: `${describeUrl(this.opts.url)} schema "${this.schema}" v${v}` };
    } catch (err) {
      return { ok: false, detail: classifyPgError(err).reason };
    }
  }

  async close(): Promise<void> {
    if (this.client && !this.opts.client) await this.client.end({ timeout: 2 });
    this.client = undefined;
  }
}

/** Applied schema version, or null when the ledger doesn't exist yet. */
export async function schemaVersion(sql: Sql, schema: string): Promise<number | null> {
  if (!SCHEMA_NAME.test(schema)) throw new Error("invalid schema name");
  const [r] = await sql.unsafe(`select to_regclass($1) as t`, [`"${schema}".schema_migrations`]);
  if (!r?.t) return null;
  const [m] = await sql.unsafe(`select coalesce(max(version), 0) as v from "${schema}".schema_migrations`);
  return Number(m.v);
}

/** Apply every pending migration, each in its own transaction. Returns the names applied. */
export async function applyMigrations(sql: Sql, schema: string, onStep?: (name: string) => void): Promise<string[]> {
  if (!SCHEMA_NAME.test(schema)) throw new Error("invalid schema name");
  await sql.unsafe(bootstrap(schema));
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    const done = await sql.begin(async (tx: any) => {
      // Serialize concurrent migrators on the ledger row.
      await tx.unsafe(`lock table "${schema}".schema_migrations in exclusive mode`);
      const [have] = await tx.unsafe(`select 1 from "${schema}".schema_migrations where version = $1`, [m.version]);
      if (have) return false;
      onStep?.(m.name);
      await tx.unsafe(m.sql(schema));
      await tx.unsafe(`insert into "${schema}".schema_migrations (version, name) values ($1, $2)`, [m.version, m.name]);
      return true;
    });
    if (done) applied.push(m.name);
  }
  return applied;
}
