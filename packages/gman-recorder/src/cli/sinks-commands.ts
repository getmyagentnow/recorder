// `gman sinks`: where finalized activity goes. Adding a sink keeps the
// existing ones (fan-out); a new sink receives activity recorded from then on.
// Postgres connection strings go to ~/.gman/.env and are never printed: output
// shows user@host:port/db only.
import fs from "node:fs";
import path from "node:path";
import type { CliContext } from "./dispatch.ts";
import type { Plan } from "./parse.ts";
import { invocation } from "./init-commands.ts";
import { daemonState, stopRunningDaemon, startDetachedUnderLock } from "../daemon/control.ts";
import { withWriterLock } from "../runtime/lock.ts";
import { readDeliveryTarget } from "../delivery/state.ts";
import {
  readSinksConfig,
  writeSinksConfig,
  seedFromTarget,
  readEnvFile,
  updateEnvFile,
  defaultUrlEnv,
  envFilePath,
  SINK_ID,
  SinksConfigError,
  type SinksConfig,
  type SinkSpec,
} from "../delivery/sinks-config.ts";
import { connect, describeUrl, checkUrl, classifyPgError, schemaVersion, applyMigrations } from "../../../gman-hooks/src/delivery/sinks/postgres-sink.ts";
import { MIGRATIONS, REQUIRED_VERSION, migrationScript } from "../../../gman-hooks/src/delivery/sinks/postgres/migrations.ts";
import { workerStateFile } from "../../../gman-hooks/src/delivery/sinks/build.ts";
import { sinkFix, clearWorkerPause, sinkRows, describeSpec } from "../delivery/sinks-status.ts";

const EXIT = { OK: 0, ERROR: 1, USAGE: 2, RUNTIME: 3 } as const;
const MAX_URL = 4096;

async function restartIfRunning(ctx: CliContext, beforeStart?: () => void): Promise<string> {
  const d = daemonState(ctx.L);
  if (d.state !== "running" && d.state !== "degraded") {
    beforeStart?.();
    return "takes effect when the recorder next starts";
  }
  return withWriterLock(ctx.L.lockFile, async () => {
    const stopped = await stopRunningDaemon(ctx.L);
    if (!stopped.ok) return `recorder failed to restart: ${stopped.error}`;
    beforeStart?.();
    const r = await startDetachedUnderLock(ctx.L, ctx.env);
    return r.ok ? `recorder restarted (pid ${r.pid})` : `recorder failed to restart: ${r.error}`;
  });
}

function configOrSeed(ctx: CliContext): { cfg: SinksConfig; seeded: boolean } {
  const cfg = readSinksConfig(ctx.L);
  if (cfg) return { cfg, seeded: false };
  return { cfg: seedFromTarget(readDeliveryTarget(ctx.L)), seeded: true };
}

function urlFromInput(raw: string): string {
  const v = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (v.length > MAX_URL) throw new SinksConfigError("connection string is too long");
  if (/[\r\n\0]/.test(v)) throw new SinksConfigError("connection string must be a single line");
  return v.trim();
}

async function probe(url: string, schema: string): Promise<{ ok: true; version: number | null } | { ok: false; reason: string }> {
  const sql = connect(url, { connectTimeoutS: 10 });
  try {
    await sql.unsafe("select 1");
    return { ok: true, version: await schemaVersion(sql, schema) };
  } catch (e) {
    return { ok: false, reason: classifyPgError(e).reason };
  } finally {
    await sql.end({ timeout: 2 }).catch(() => {});
  }
}

export async function cmdSinksAdd(plan: Plan, ctx: CliContext): Promise<number> {
  const io = ctx.io;
  const inv = invocation(ctx.env);
  const id = plan.sinkId!;
  if (!SINK_ID.test(id)) {
    io.err("sink names use lowercase letters, digits and dashes, starting with a letter (max 32)");
    return EXIT.USAGE;
  }
  const { cfg, seeded } = configOrSeed(ctx);
  if (cfg.sinks.some((s) => s.id === id)) {
    io.err(`a sink named ${id} already exists (see: ${inv} sinks list)`);
    return EXIT.ERROR;
  }
  let spec: SinkSpec;
  if (plan.sinkType === "file" || plan.sinkType === "gateway") {
    if (cfg.sinks.some((s) => s.type === plan.sinkType)) {
      io.err(`there is already a ${plan.sinkType} sink`);
      return EXIT.ERROR;
    }
    spec = { id, type: plan.sinkType };
  } else {
    let url: string;
    if (plan.stdinMode === "required") {
      if (io.stdin == null) {
        io.err("--url-stdin: nothing on stdin");
        return EXIT.USAGE;
      }
      url = urlFromInput(io.stdin);
    } else if (io.promptSecret) {
      url = urlFromInput(await io.promptSecret("Postgres connection string (hidden): "));
    } else {
      io.err("pipe the connection string with --url-stdin, or run this in a terminal");
      return EXIT.USAGE;
    }
    const shape = checkUrl(url);
    if (!shape.ok) {
      io.err(`that connection string won't work: ${shape.reason}`);
      return EXIT.USAGE;
    }
    const schema = plan.schema ?? "gman";
    const urlEnv = plan.urlEnv ?? defaultUrlEnv(id);
    spec = { id, type: "postgres", url_env: urlEnv, schema };
    let version: number | null = null;
    if (!plan.noTest) {
      const p = await probe(url, schema);
      if (!p.ok) {
        io.err(`couldn't use ${describeUrl(url)}: ${p.reason}`);
        io.err(`nothing was saved. Fix it and try again, or add --no-test to save it anyway.`);
        return EXIT.ERROR;
      }
      version = p.version;
      io.out(`connected to ${describeUrl(url)}`);
    }
    updateEnvFile(ctx.L, urlEnv, url);
    io.out(`connection string saved to ${envFilePath(ctx.L)} as ${urlEnv} (0600)`);
    if (plan.noTest || version === null || version < REQUIRED_VERSION) io.out(`next: create its tables with \`${inv} sinks migrate ${id}\` (or print the SQL for your DBA: \`${inv} sinks sql ${id}\`)`);
  }
  cfg.sinks.push(spec);
  writeSinksConfig(ctx.L, cfg);
  if (seeded) io.out(`created ${path.join(ctx.L.root, "sinks.json")}: ${cfg.sinks[0].id} (your current destination) plus ${id}`);
  io.out(`added ${id}: ${describeSpec(spec, spec.type === "postgres" ? readEnvFile(ctx.L) : null)}`);
  io.out(`${id} receives activity recorded from now on; earlier sessions aren't copied.`);
  if (spec.type === "gateway" && readDeliveryTarget(ctx.L).kind !== "external") io.out(`note: cloud isn't set up yet; run \`${inv} init --cloud\``);
  io.out(await restartIfRunning(ctx));
  return EXIT.OK;
}

export async function cmdSinksRemove(plan: Plan, ctx: CliContext): Promise<number> {
  const io = ctx.io;
  const cfg = readSinksConfig(ctx.L);
  const spec = cfg?.sinks.find((s) => s.id === plan.sinkId);
  if (!cfg || !spec) {
    io.err(`no sink named ${plan.sinkId}`);
    return EXIT.ERROR;
  }
  if (cfg.sinks.length === 1) {
    io.err("that's the only sink; add another before removing it");
    return EXIT.ERROR;
  }
  cfg.sinks = cfg.sinks.filter((s) => s.id !== spec.id);
  writeSinksConfig(ctx.L, cfg);
  if (spec.type === "postgres" && !cfg.sinks.some((s) => s.type === "postgres" && s.url_env === spec.url_env)) updateEnvFile(ctx.L, spec.url_env, null);
  if (spec.id !== cfg.legacy_sink) fs.rmSync(workerStateFile(ctx.L.root, spec.id, cfg.legacy_sink), { force: true });
  io.out(`removed ${spec.id}${spec.type === "postgres" ? " and its saved connection string. Nothing was deleted from the database." : "."}`);
  io.out(await restartIfRunning(ctx));
  return EXIT.OK;
}

export function cmdSinksList(ctx: CliContext): number {
  const io = ctx.io;
  const inv = invocation(ctx.env);
  const r = sinkRows(ctx.L);
  if (!r) {
    const t = readDeliveryTarget(ctx.L);
    io.out(`one destination (no sinks.json): ${t.kind === "external" ? `GMAN cloud at ${t.id}` : t.kind === "local" ? "local files (~/.gman/sessions)" : "loopback (development default)"}`);
    io.out(`add another with: ${inv} sinks add postgres <name>`);
    return EXIT.OK;
  }
  let bad = false;
  for (const row of r.rows) {
    const c = row.counts;
    const progress = c ? `pending ${c.pending}, written ${c.acked}${c.evicted ? `, not written ${c.evicted}` : ""}${c.quarantined ? `, set aside ${c.quarantined}` : ""}` : "no progress yet";
    io.out(`${row.spec.id.padEnd(12)} ${row.paused ? `PAUSED (${row.paused})` : row.retrying ? `retrying (${row.retrying.reason})` : "ok"}  ${row.detail}`);
    io.out(`${"".padEnd(12)} ${progress}`);
    if (row.paused) {
      bad = true;
      const fix = sinkFix(inv, row.spec, row.paused);
      if (fix) io.out(`${"".padEnd(12)} fix: ${fix}`);
    }
  }
  return bad ? EXIT.ERROR : EXIT.OK;
}

function postgresSpec(ctx: CliContext, id: string): { spec: Extract<SinkSpec, { type: "postgres" }>; url: string } | string {
  const cfg = readSinksConfig(ctx.L);
  const spec = cfg?.sinks.find((s) => s.id === id);
  if (!spec) return `no sink named ${id}`;
  if (spec.type !== "postgres") return `${id} is a ${spec.type} sink; this works on postgres sinks`;
  const url = readEnvFile(ctx.L).get(spec.url_env);
  if (!url) return `${spec.url_env} isn't in ${envFilePath(ctx.L)}; re-add the sink with its connection string`;
  return { spec, url };
}

export async function cmdSinksTest(plan: Plan, ctx: CliContext): Promise<number> {
  const io = ctx.io;
  const inv = invocation(ctx.env);
  const cfg = readSinksConfig(ctx.L);
  const spec = cfg?.sinks.find((s) => s.id === plan.sinkId);
  if (!spec) {
    io.err(`no sink named ${plan.sinkId}`);
    return EXIT.ERROR;
  }
  if (spec.type !== "postgres") {
    io.out(`${spec.id}: ${describeSpec(spec, null)}; nothing to test over the network (see \`${inv} sinks list\`)`);
    return EXIT.OK;
  }
  const p = postgresSpec(ctx, spec.id);
  if (typeof p === "string") {
    io.err(p);
    return EXIT.ERROR;
  }
  const r = await probe(p.url, p.spec.schema);
  if (!r.ok) {
    io.out(`${spec.id}: can't use ${describeUrl(p.url)} (${r.reason})`);
    const fix = sinkFix(inv, spec, r.reason);
    if (fix) io.out(`fix: ${fix}`);
    return EXIT.ERROR;
  }
  if (r.version === null || r.version < REQUIRED_VERSION) {
    io.out(`${spec.id}: connected to ${describeUrl(p.url)}; schema "${p.spec.schema}" ${r.version === null ? "not set up" : `at v${r.version}, needs v${REQUIRED_VERSION}`}`);
    io.out(`fix: ${inv} sinks migrate ${spec.id}`);
    return EXIT.ERROR;
  }
  io.out(`${spec.id}: ok, ${describeUrl(p.url)} schema "${p.spec.schema}" v${r.version}`);
  return EXIT.OK;
}

export async function cmdSinksMigrate(plan: Plan, ctx: CliContext): Promise<number> {
  const io = ctx.io;
  const p = postgresSpec(ctx, plan.sinkId!);
  if (typeof p === "string") {
    io.err(p);
    return EXIT.ERROR;
  }
  const sql = connect(p.url, { connectTimeoutS: 10 });
  try {
    let have: number | null;
    try {
      have = await schemaVersion(sql, p.spec.schema);
    } catch (e) {
      io.err(`couldn't use ${describeUrl(p.url)}: ${classifyPgError(e).reason}`);
      return EXIT.ERROR;
    }
    const pending = MIGRATIONS.filter((m) => m.version > (have ?? 0));
    if (!pending.length) {
      io.out(`${p.spec.id}: schema "${p.spec.schema}" is up to date (v${have})`);
    } else {
      io.out(`${describeUrl(p.url)}, schema "${p.spec.schema}": will apply ${pending.map((m) => m.name).join(", ")}`);
      io.out(`(to review the SQL first: ${invocation(ctx.env)} sinks sql ${p.spec.id}${have ? ` --from ${have}` : ""})`);
      if (!plan.yes) {
        if (!io.confirm) {
          io.err("re-run with --yes to apply");
          return EXIT.USAGE;
        }
        if (!(await io.confirm("Apply? [Y/n] "))) {
          io.out("nothing changed");
          return EXIT.OK;
        }
      }
      try {
        const applied = await applyMigrations(sql, p.spec.schema, (name) => io.out(`  applying ${name}`));
        io.out(`applied ${applied.length} migration(s); schema "${p.spec.schema}" is at v${REQUIRED_VERSION}`);
      } catch (e) {
        io.err(`migration failed and was rolled back: ${classifyPgError(e).reason}`);
        return EXIT.ERROR;
      }
    }
  } finally {
    await sql.end({ timeout: 2 }).catch(() => {});
  }
  // A pause caused by the missing schema can lift now.
  const cfg = readSinksConfig(ctx.L)!;
  const file = workerStateFile(ctx.L.root, p.spec.id, cfg.legacy_sink);
  const msg = await restartIfRunning(ctx, () => {
    const was = clearWorkerPause(file, (r) => r === "postgres_schema_missing" || r === "postgres_schema_outdated");
    if (was) io.out(`${p.spec.id}: delivery resumed (was paused: ${was})`);
  });
  io.out(msg);
  return EXIT.OK;
}

export function cmdSinksSql(plan: Plan, ctx: CliContext): number {
  let schema = plan.schema;
  if (plan.sinkId) {
    const spec = readSinksConfig(ctx.L)?.sinks.find((s) => s.id === plan.sinkId);
    if (!spec || spec.type !== "postgres") {
      ctx.io.err(spec ? `${plan.sinkId} isn't a postgres sink` : `no sink named ${plan.sinkId}`);
      return EXIT.ERROR;
    }
    schema = spec.schema;
  }
  ctx.io.out(migrationScript(schema ?? "gman", plan.fromVersion ?? 0).trimEnd());
  return EXIT.OK;
}
