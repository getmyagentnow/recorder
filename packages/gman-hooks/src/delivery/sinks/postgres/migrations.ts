// Numbered schema migrations for the Postgres sink. The recorder never applies
// these on its own: the user runs `gman sinks migrate <id>`, or prints them with
// `gman sinks sql <id>` and runs them however their team changes schemas.
//
// Migrations are append-only. Never edit a shipped one; add the next number.
// Tables store gman.activity.v1 records verbatim in `activity`; every other
// column is a copy for indexing. Views flatten the record for reading.

export const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export interface Migration {
  version: number;
  name: string;
  sql: (schema: string) => string;
}

const q = (schema: string): string => {
  if (!SCHEMA_NAME.test(schema)) throw new Error("invalid schema name");
  return `"${schema}"`;
};

/** Creates the schema and the migrations ledger. Safe to run repeatedly. */
export const bootstrap = (schema: string): string => `create schema if not exists ${q(schema)};
create table if not exists ${q(schema)}.schema_migrations (
  version    integer primary key,
  name       text not null,
  applied_at timestamptz not null default now()
);`;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "0001_activities",
    sql: (s) => `create table ${q(s)}.activities (
  event_id       text primary key,
  session_id     text not null,
  activity_type  text not null,
  occurred_at    timestamptz,
  observed_at    timestamptz,
  sequence       integer,
  schema_version text not null,
  activity       jsonb not null,
  inserted_at    timestamptz not null default now()
);
create index activities_session_idx on ${q(s)}.activities (session_id, occurred_at, sequence);
create index activities_type_idx on ${q(s)}.activities (activity_type, occurred_at);`,
  },
  {
    version: 2,
    name: "0002_views",
    sql: (s) => `-- One row per activity. Order a session with: order by at nulls last, sequence
create view ${q(s)}.session_timeline as
select
  a.session_id,
  a.event_id,
  coalesce(a.occurred_at, a.observed_at) as at,
  a.sequence,
  a.activity_type,
  a.activity->>'execution_status' as status,
  coalesce(a.activity->'tool'->>'name', a.activity->'llm'->>'model', a.activity->'subagent'->>'agent_type') as subject,
  coalesce((a.activity->'tool'->>'duration_ms')::numeric, (a.activity->'llm'->>'duration_ms')::numeric, (a.activity->'subagent'->>'duration_ms')::numeric) as duration_ms,
  (a.activity->'llm'->>'input_tokens')::numeric as input_tokens,
  (a.activity->'llm'->>'output_tokens')::numeric as output_tokens,
  (a.activity->'llm'->>'cost_usd')::numeric as cost_usd,
  coalesce((a.activity->'provenance'->>'hook')::boolean, false) as from_hook,
  coalesce((a.activity->'provenance'->>'otel')::boolean, false) as from_telemetry,
  a.activity
from ${q(s)}.activities a;

-- One row per session, the same figures \`gman open --json\` reports.
create view ${q(s)}.sessions as
select
  a.session_id,
  min(a.activity->'source'->>'source_session_id') as provider_session_id,
  count(*) as activities,
  count(*) filter (where a.activity_type = 'llm.request') as llm_requests,
  count(*) filter (where a.activity_type = 'tool.call') as tool_calls,
  count(*) filter (where a.activity_type = 'tool.call' and a.activity->>'execution_status' = 'failure') as tool_failures,
  count(*) filter (where a.activity_type = 'tool.call' and (a.activity->'provenance'->>'hook')::boolean and (a.activity->'provenance'->>'otel')::boolean) as joined_tool_calls,
  count(*) filter (where a.activity_type = 'tool.call' and a.activity->'provenance'->>'orphan_reason' = 'hook_only') as hook_only_tool_calls,
  count(*) filter (where a.activity_type = 'subagent.lifecycle' and a.activity->'subagent'->>'phase' = 'start') as subagents,
  count(*) filter (where a.activity_type = 'capture.gap') as capture_gaps,
  coalesce(sum((a.activity->'llm'->>'input_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as input_tokens,
  coalesce(sum((a.activity->'llm'->>'output_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as output_tokens,
  round(coalesce(sum((a.activity->'llm'->>'cost_usd')::numeric) filter (where a.activity_type = 'llm.request'), 0), 6) as cost_usd,
  min(coalesce(a.occurred_at, a.observed_at)) as first_at,
  max(coalesce(a.occurred_at, a.observed_at)) as last_at
from ${q(s)}.activities a
group by a.session_id;

create view ${q(s)}.tool_calls as
select
  a.session_id,
  a.event_id,
  coalesce(a.occurred_at, a.observed_at) as at,
  a.activity->'tool'->>'name' as tool,
  coalesce((a.activity->'tool'->>'is_mcp')::boolean, false) as is_mcp,
  a.activity->'tool'->>'mcp_server' as mcp_server,
  a.activity->>'execution_status' as status,
  a.activity->'tool'->>'error_kind' as error_kind,
  (a.activity->'tool'->>'duration_ms')::numeric as duration_ms,
  coalesce((a.activity->'provenance'->>'hook')::boolean, false) as from_hook,
  coalesce((a.activity->'provenance'->>'otel')::boolean, false) as from_telemetry
from ${q(s)}.activities a
where a.activity_type = 'tool.call';`,
  },
  {
    version: 3,
    name: "0003_cache_tokens",
    sql: (s) => `-- Cache tokens are most of what the model reads; 0002 summed uncached input only.
-- input_tokens keeps its meaning (uncached); total_input_tokens is everything the model read.
-- Columns are appended so existing queries keep working.
create or replace view ${q(s)}.session_timeline as
select
  a.session_id,
  a.event_id,
  coalesce(a.occurred_at, a.observed_at) as at,
  a.sequence,
  a.activity_type,
  a.activity->>'execution_status' as status,
  coalesce(a.activity->'tool'->>'name', a.activity->'llm'->>'model', a.activity->'subagent'->>'agent_type') as subject,
  coalesce((a.activity->'tool'->>'duration_ms')::numeric, (a.activity->'llm'->>'duration_ms')::numeric, (a.activity->'subagent'->>'duration_ms')::numeric) as duration_ms,
  (a.activity->'llm'->>'input_tokens')::numeric as input_tokens,
  (a.activity->'llm'->>'output_tokens')::numeric as output_tokens,
  (a.activity->'llm'->>'cost_usd')::numeric as cost_usd,
  coalesce((a.activity->'provenance'->>'hook')::boolean, false) as from_hook,
  coalesce((a.activity->'provenance'->>'otel')::boolean, false) as from_telemetry,
  a.activity,
  (a.activity->'llm'->>'cache_read_tokens')::numeric as cache_read_tokens,
  (a.activity->'llm'->>'cache_creation_tokens')::numeric as cache_creation_tokens
from ${q(s)}.activities a;

create or replace view ${q(s)}.sessions as
select
  a.session_id,
  min(a.activity->'source'->>'source_session_id') as provider_session_id,
  count(*) as activities,
  count(*) filter (where a.activity_type = 'llm.request') as llm_requests,
  count(*) filter (where a.activity_type = 'tool.call') as tool_calls,
  count(*) filter (where a.activity_type = 'tool.call' and a.activity->>'execution_status' = 'failure') as tool_failures,
  count(*) filter (where a.activity_type = 'tool.call' and (a.activity->'provenance'->>'hook')::boolean and (a.activity->'provenance'->>'otel')::boolean) as joined_tool_calls,
  count(*) filter (where a.activity_type = 'tool.call' and a.activity->'provenance'->>'orphan_reason' = 'hook_only') as hook_only_tool_calls,
  count(*) filter (where a.activity_type = 'subagent.lifecycle' and a.activity->'subagent'->>'phase' = 'start') as subagents,
  count(*) filter (where a.activity_type = 'capture.gap') as capture_gaps,
  coalesce(sum((a.activity->'llm'->>'input_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as input_tokens,
  coalesce(sum((a.activity->'llm'->>'output_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as output_tokens,
  round(coalesce(sum((a.activity->'llm'->>'cost_usd')::numeric) filter (where a.activity_type = 'llm.request'), 0), 6) as cost_usd,
  min(coalesce(a.occurred_at, a.observed_at)) as first_at,
  max(coalesce(a.occurred_at, a.observed_at)) as last_at,
  coalesce(sum((a.activity->'llm'->>'cache_read_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as cache_read_tokens,
  coalesce(sum((a.activity->'llm'->>'cache_creation_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as cache_creation_tokens,
  coalesce(sum(coalesce((a.activity->'llm'->>'input_tokens')::numeric, 0) + coalesce((a.activity->'llm'->>'cache_read_tokens')::numeric, 0) + coalesce((a.activity->'llm'->>'cache_creation_tokens')::numeric, 0)) filter (where a.activity_type = 'llm.request'), 0) as total_input_tokens
from ${q(s)}.activities a
group by a.session_id;`,
  },
  {
    version: 4,
    name: "0004_exit_codes_and_repo",
    sql: (s) => `-- Shell exit codes and command categories on tool calls; the repository and branch a
-- session started in. Columns are appended so existing queries keep working. repo and
-- branch are null unless the recorder runs with GMAN_PLAIN_REPO_NAMES=1; repo_id and
-- branch_id group sessions either way.
create or replace view ${q(s)}.session_timeline as
select
  a.session_id,
  a.event_id,
  coalesce(a.occurred_at, a.observed_at) as at,
  a.sequence,
  a.activity_type,
  a.activity->>'execution_status' as status,
  coalesce(a.activity->'tool'->>'name', a.activity->'llm'->>'model', a.activity->'subagent'->>'agent_type') as subject,
  coalesce((a.activity->'tool'->>'duration_ms')::numeric, (a.activity->'llm'->>'duration_ms')::numeric, (a.activity->'subagent'->>'duration_ms')::numeric) as duration_ms,
  (a.activity->'llm'->>'input_tokens')::numeric as input_tokens,
  (a.activity->'llm'->>'output_tokens')::numeric as output_tokens,
  (a.activity->'llm'->>'cost_usd')::numeric as cost_usd,
  coalesce((a.activity->'provenance'->>'hook')::boolean, false) as from_hook,
  coalesce((a.activity->'provenance'->>'otel')::boolean, false) as from_telemetry,
  a.activity,
  (a.activity->'llm'->>'cache_read_tokens')::numeric as cache_read_tokens,
  (a.activity->'llm'->>'cache_creation_tokens')::numeric as cache_creation_tokens,
  (a.activity->'tool'->>'exit_code')::integer as exit_code,
  a.activity->'tool'->>'command_category' as command_category
from ${q(s)}.activities a;

create or replace view ${q(s)}.sessions as
select
  a.session_id,
  min(a.activity->'source'->>'source_session_id') as provider_session_id,
  count(*) as activities,
  count(*) filter (where a.activity_type = 'llm.request') as llm_requests,
  count(*) filter (where a.activity_type = 'tool.call') as tool_calls,
  count(*) filter (where a.activity_type = 'tool.call' and a.activity->>'execution_status' = 'failure') as tool_failures,
  count(*) filter (where a.activity_type = 'tool.call' and (a.activity->'provenance'->>'hook')::boolean and (a.activity->'provenance'->>'otel')::boolean) as joined_tool_calls,
  count(*) filter (where a.activity_type = 'tool.call' and a.activity->'provenance'->>'orphan_reason' = 'hook_only') as hook_only_tool_calls,
  count(*) filter (where a.activity_type = 'subagent.lifecycle' and a.activity->'subagent'->>'phase' = 'start') as subagents,
  count(*) filter (where a.activity_type = 'capture.gap') as capture_gaps,
  coalesce(sum((a.activity->'llm'->>'input_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as input_tokens,
  coalesce(sum((a.activity->'llm'->>'output_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as output_tokens,
  round(coalesce(sum((a.activity->'llm'->>'cost_usd')::numeric) filter (where a.activity_type = 'llm.request'), 0), 6) as cost_usd,
  min(coalesce(a.occurred_at, a.observed_at)) as first_at,
  max(coalesce(a.occurred_at, a.observed_at)) as last_at,
  coalesce(sum((a.activity->'llm'->>'cache_read_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as cache_read_tokens,
  coalesce(sum((a.activity->'llm'->>'cache_creation_tokens')::numeric) filter (where a.activity_type = 'llm.request'), 0) as cache_creation_tokens,
  coalesce(sum(coalesce((a.activity->'llm'->>'input_tokens')::numeric, 0) + coalesce((a.activity->'llm'->>'cache_read_tokens')::numeric, 0) + coalesce((a.activity->'llm'->>'cache_creation_tokens')::numeric, 0)) filter (where a.activity_type = 'llm.request'), 0) as total_input_tokens,
  (array_agg(a.activity->'session'->'repo'->>'id' order by coalesce(a.occurred_at, a.observed_at), a.event_id) filter (where a.activity_type = 'session.start' and a.activity->'session'->'repo' is not null))[1] as repo_id,
  (array_agg(a.activity->'session'->'repo'->>'name' order by coalesce(a.occurred_at, a.observed_at), a.event_id) filter (where a.activity_type = 'session.start' and a.activity->'session'->'repo' is not null))[1] as repo,
  (array_agg(a.activity->'session'->'repo'->>'branch_id' order by coalesce(a.occurred_at, a.observed_at), a.event_id) filter (where a.activity_type = 'session.start' and a.activity->'session'->'repo' is not null))[1] as branch_id,
  (array_agg(a.activity->'session'->'repo'->>'branch' order by coalesce(a.occurred_at, a.observed_at), a.event_id) filter (where a.activity_type = 'session.start' and a.activity->'session'->'repo' is not null))[1] as branch,
  count(*) filter (where a.activity_type = 'tool.call' and a.activity->'tool'->>'command_category' = 'test') as test_runs
from ${q(s)}.activities a
group by a.session_id;

create or replace view ${q(s)}.tool_calls as
select
  a.session_id,
  a.event_id,
  coalesce(a.occurred_at, a.observed_at) as at,
  a.activity->'tool'->>'name' as tool,
  coalesce((a.activity->'tool'->>'is_mcp')::boolean, false) as is_mcp,
  a.activity->'tool'->>'mcp_server' as mcp_server,
  a.activity->>'execution_status' as status,
  a.activity->'tool'->>'error_kind' as error_kind,
  (a.activity->'tool'->>'duration_ms')::numeric as duration_ms,
  coalesce((a.activity->'provenance'->>'hook')::boolean, false) as from_hook,
  coalesce((a.activity->'provenance'->>'otel')::boolean, false) as from_telemetry,
  (a.activity->'tool'->>'exit_code')::integer as exit_code,
  a.activity->'tool'->>'command_category' as command_category
from ${q(s)}.activities a
where a.activity_type = 'tool.call';`,
  },
];

/** The schema version this build writes against. */
export const REQUIRED_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/** Everything a DBA needs to run by hand, from `fromVersion` up, each step in its own transaction. */
export function migrationScript(schema: string, fromVersion = 0): string {
  const parts = [`-- GMAN recorder: Postgres sink schema "${schema}"`, bootstrap(schema)];
  for (const m of MIGRATIONS) {
    if (m.version <= fromVersion) continue;
    parts.push(`\n-- ${m.name}\nbegin;\n${m.sql(schema)}\ninsert into ${q(schema)}.schema_migrations (version, name) values (${m.version}, '${m.name}');\ncommit;`);
  }
  return parts.join("\n") + "\n";
}
