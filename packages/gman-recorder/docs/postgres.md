# Sending sessions to your own Postgres

The recorder can write each finalized activity record to a Postgres database you run, alongside (or instead of) the
local files and GMAN cloud. Records are the same `gman.activity.v1` metadata the other destinations get: event types,
tool names (and MCP server names), the file or directory a file tool worked on (as a path relative to the project, or
only the file name when it's outside the project), model names, token counts and cost, timings, status, subagent
types, session and tool-call ids, each shell command's exit code and kind (test, build, lint, typecheck, install, git,
script, file or other), and a keyed id for the git repository and branch a session started in. Prompt text, file
contents, commands, search patterns and command output are not part of them. Repository and branch names are included
only when the recorder runs with `GMAN_PLAIN_REPO_NAMES=1`.

Works with Postgres 13 and later, including Supabase, Neon, RDS and anything behind PgBouncer.

## Set it up

```bash
gman sinks add postgres pg-main          # paste the connection string when asked (hidden)
gman sinks migrate pg-main               # creates the schema, the table and the views
gman sinks list                          # each destination, with what's written and what's waiting
```

`add` checks the connection before saving anything. The connection string goes to `~/.gman/.env` (mode 0600) under
`GMAN_SINK_PG_MAIN_URL`; `~/.gman/sinks.json` only names that variable. Nothing prints the connection string, only
`user@host:port/database`.

From a script, pipe the connection string instead of typing it:

```bash
printf '%s' "$DATABASE_URL" | gman sinks add postgres pg-main --url-stdin
```

Options for `add postgres`: `--schema <name>` (default `gman`), `--url-env <VAR>` to choose the variable name, and
`--no-test` to save without connecting.

A new destination receives activity recorded from the moment it's added. Earlier sessions are not copied into it.

### If you'd rather run the SQL yourself

`migrate` applies numbered migrations, each in its own transaction, and records them in `gman.schema_migrations`.
To have a DBA apply them instead, print them:

```bash
gman sinks sql pg-main            # everything, from an empty database
gman sinks sql pg-main --from 1   # only what comes after version 1
```

The recorder never changes your schema on its own.

### TLS

If the connection string has no `sslmode`, the recorder uses TLS for any host other than localhost (`require`:
encrypted, certificate not verified, the same as libpq). Set `sslmode=verify-full` to verify the certificate, or
`sslmode=disable` for a server without TLS on a network you trust.

### Least-privilege user

The recorder only needs to insert into one table (and `migrate` needs to create things once). A user for day-to-day
writes:

```sql
create role gman_writer login password '...';
grant usage on schema gman to gman_writer;
grant select, insert on gman.activities to gman_writer;
grant select on gman.schema_migrations to gman_writer;
```

Run `migrate` with an owner account, then add the sink with the `gman_writer` connection string.

## What's in the database

`gman.activities` holds one row per activity record. `activity` is the record exactly as the recorder produced it
(jsonb); the other columns are copies of fields from it, for indexing.

| column | |
|---|---|
| `event_id` | primary key; the record's id |
| `session_id` | GMAN session id (the same id `gman open` and the cockpit use) |
| `activity_type` | `session.start`, `prompt.submit`, `llm.request`, `tool.call`, `subagent.lifecycle`, `capture.gap`, ... |
| `occurred_at`, `observed_at` | when it happened, when the recorder saw it |
| `sequence` | order within the session where times tie |
| `activity` | the full record |

Three views flatten the record for reading: `gman.session_timeline`, `gman.sessions` and `gman.tool_calls`. Token columns follow
Claude Code: `input_tokens` is uncached input only; `cache_read_tokens` and `cache_creation_tokens` are the rest, and
`total_input_tokens` (in `gman.sessions`) is everything the model read.

`exit_code` and `command_category` (in `gman.tool_calls` and `gman.session_timeline`) are set for shell commands.
`exit_code` is the exit status of the command `command_category` describes. It is null when Claude Code reported none
(a command that timed out, was interrupted, or is still running in the background), and when the status belongs to a
different command: `npm test | tail` is a test, but its status is `tail`'s. `gman.sessions` has `test_runs`, and `repo_id` and `branch_id`: keyed ids that group sessions by
repository and branch without naming them. They are computed with a key kept on the recording machine
(`~/.gman/state/repo-key`), so the same repository gets a different id on each machine; set the same
`GMAN_REPO_HASH_KEY` (16 characters or more) on every machine and CI runner to group across them. `repo` and `branch`
are the names, and are null unless the recorder runs with `GMAN_PLAIN_REPO_NAMES=1`.

## Reading a session back

The latest sessions:

```sql
select session_id, first_at, last_at, activities, tool_calls, tool_failures, llm_requests, total_input_tokens, output_tokens, cost_usd
from gman.sessions
order by last_at desc
limit 10;
```

One session's timeline:

```sql
select at, activity_type, subject, status, duration_ms, from_hook, from_telemetry
from gman.session_timeline
where session_id = '...'
order by at nulls last, sequence;
```

`subject` is the tool name for tool calls, the model for model calls and the agent type for subagents.
`from_hook` and `from_telemetry` say which source the record came from; both true means the hook and Claude Code's
own telemetry agreed on it.

Failing tools across all sessions this week:

```sql
select tool, count(*) as failures
from gman.tool_calls
where status = 'failure' and at > now() - interval '7 days'
group by tool
order by failures desc;
```

Sessions where code changed and no test ran:

```sql
select s.session_id, s.repo_id, s.branch_id, s.first_at
from gman.sessions s
where s.test_runs = 0
  and exists (select 1 from gman.tool_calls t
              where t.session_id = s.session_id and t.tool in ('Edit', 'Write', 'MultiEdit', 'NotebookEdit'));
```

Or open a session in the recorder's viewer straight from the database:

```bash
gman open --from pg-main            # the latest session
gman open --from pg-main 3f2a       # a session whose id starts with 3f2a
```

## When the database is unavailable

Destinations are independent. If Postgres is down, local files and cloud keep receiving records, and Postgres's
share waits in the recorder's queue under `~/.gman`. When it's reachable again the waiting records are written.
Writes are keyed by `event_id`, so a record that arrives twice is stored once.

`gman sinks list` and `gman doctor` show a destination that is waiting (`retrying (postgres_unreachable)`) or paused,
with the fix for a pause:

| reason | fix |
|---|---|
| `postgres_schema_missing` / `postgres_schema_outdated` | `gman sinks migrate <name>` |
| `postgres_auth_failed`, `postgres_url_missing` | remove and re-add the sink with a working connection string |
| `postgres_permission_denied` | grant the user insert on the table, then `gman delivery resume` |
| `postgres_tls_failed` | fix the certificate, or set `sslmode` in the connection string |

Records wait for at most the recorder's queue age limit (7 days by default). After that they're dropped for the
destination that never took them, and `gman doctor` reports how many.

## Retention

The recorder doesn't delete anything from your database. To keep 90 days:

```sql
delete from gman.activities where coalesce(occurred_at, observed_at) < now() - interval '90 days';
```

## Removing it

```bash
gman sinks remove pg-main
```

This stops sending to it and deletes its saved connection string. Nothing is deleted from the database.
