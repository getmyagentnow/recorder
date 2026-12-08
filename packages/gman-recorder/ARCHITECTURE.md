# How the recorder works

This describes the path a coding agent's event takes from capture to a stored activity record, what each stage keeps,
and where the trust boundaries are. Claude Code is the agent supported today; the agent-specific parts are the hook and
telemetry setup in `gman init` and the adapters in `gman-activity-core`, and everything after normalization is
agent-neutral. Paths assume the default `GMAN_HOME` of `~/.gman`.

```
Claude Code hooks ──► gman hook ──┐
                                  ├─► journal ─► finality ─► normalize ─► outbox ─► sinks
Claude Code OTel logs ─► receiver ┘      │                                          (local files,
                                         └─► raw store                               GMAN cloud,
                                                                                     your Postgres)
```

The code is in three packages: `gman-recorder` (the `gman` command, install and lifecycle), `gman-hooks` (capture,
journal, finality, outbox, sinks) and `gman-activity-core` (adapters and normalization). Only `@gman-ai/recorder` is
published; the other two are bundled into it.

The reasoning behind the main design choices, and what each one costs, is in [docs/decisions.md](docs/decisions.md).

## Capture

**Hooks.** Claude Code runs `gman hook <event>` for seven events (session start/end, before and after each tool call,
tool failures, subagent start/stop). The hook reads the event JSON from stdin to the end, keeps the first 64 KiB (with
the original size and a truncation marker), appends one framed record to the journal and exits 0. It writes nothing to
stdout and makes no network calls, so it can't block or fail a tool call. If the recorder daemon isn't running, the hook
starts it in the background, at most once every 30 seconds, and doesn't wait for it.

**Telemetry.** Claude Code's own OTel logs exporter sends OTLP/HTTP JSON to the recorder's receiver. The receiver binds
`127.0.0.1` on a port chosen at install time and rejects any request without the per-install secret header, which is
configured alongside the exporter settings. Bodies are capped at 4 MiB compressed and 32 MiB decompressed, enforced
while streaming. A request that fits one journal frame (about 250 KiB) is stored as received. A larger one is split
into several valid OTLP requests, each record under its own resource and scope, and stored as one batch: the frames go
in with a single write under the journal lock, and readers pass a batch on only when every part is present, so a
crash mid-write leaves nothing behind. Replies follow OTLP/HTTP: 200 once stored, with `partialSuccess` if a single
record was too large for any frame; 503 with `Retry-After` when the journal is busy or failing, which the exporter
retries; 400 or 413 only for data that can never be stored. Refusals and retries are counted in
`state/telemetry-outcomes.json`, and `gman doctor` reports them. Telemetry sent while the daemon is down is lost; `gman doctor`
reports the downtime windows.

## Journal and raw store

The journal (`journal/`) is append-only, length-prefixed frames with a CRC, so a torn write is detected and skipped on
read. Hooks and the daemon append from separate processes; a directory lock serializes them. Sealed segments are
deleted after 24 hours once no unfinished activity depends on them.

The daemon mirrors raw payloads into the raw store (`raw/`), kept for 24 hours or 256 MiB, whichever comes first. The
journal and raw store hold what Claude Code sent, which can include prompts, file contents and command output. They
never leave the machine.

## Finality and normalization

The finality engine groups journal records by explicit identifiers only (session id, `tool_use_id`, `request_id`),
never by timing. A group is finalized once its terminal evidence has arrived and a short settlement window has passed,
or after a hard timeout, in which case the activity is marked partial.

Normalization (`gman-activity-core`) uses adapters pinned to the Claude Code 2.1 hook and OTLP shapes and produces
`gman.activity.v1` records. A tool call seen by both a hook and telemetry is joined by `tool_use_id` into one record that
says it came from both. What goes into a record is an allowlist:

- event type, tool name, timings, status, token counts and cost, model, MCP server and subagent type;
- for file tools (Read, Edit, Write, NotebookEdit, Glob, Grep) the target path relative to the project, or only the file
  name when it is outside the project;
- for Bash, a command category (test, typecheck, lint, build, install, git, script, file, other) classified from the
  command text on this machine, and the exit code (from the hook payload's `Exit code <n>` line, or 0/1 from a
  successful result) when it is the status of the command the category describes;
- on `session.start`, the git repository and branch the session started in, read from `.git` under the session's
  working directory (no git process) when the daemon first sees the SessionStart hook: keyed HMAC-SHA256 ids, plus the
  plain names. If that is more than two minutes after the hook ran, the branch is left out;
- nothing from prompts, command text, file contents or tool output.

Plain repository and branch names go only to the local session files. The delivery worker removes them before every
other sink, the GMAN cloud and Postgres included, unless the daemon runs with `GMAN_PLAIN_REPO_NAMES=1`. The ids use a
per-machine key in `~/.gman/state/repo-key` (0600, created on first use); `GMAN_REPO_HASH_KEY` (16 characters or more)
replaces it so several machines or CI runners group the same repository together. A shorter one is rejected: sessions
carry no repository ids and `doctor` fails until it is fixed. Remote URLs are
reduced to `host/owner/repo` before anything else uses them, so credentials in a remote URL never reach a record.

Strings that survive the allowlist are length-capped and redacted if they look like a secret, and each record has a
hard size limit. Each record's `event_id` is derived from its source identifiers, so normalizing the same event again
gives the same id, and sinks store it once.

Telemetry is enabled for the whole machine (Claude Code only accepts those settings at user level), so sessions from
projects without the hooks also reach the receiver. Sessions that produced no hook records yield no activity records;
their raw payloads age out of the journal and raw store with everything else.

## Outbox and sinks

Finalized records go into a durable outbox (`outbox/`) with one delivery slot per configured sink. A record stays
pending until every sink has taken it (or rejected it for good), so a sink that is down holds only its own share. Pending
records older than 7 days, or past 64 MiB in total, are dropped for the sink that never took them, and `gman doctor`
reports how many.

| Sink | Where | Writes |
|---|---|---|
| Local files | `sessions/<session>.jsonl` | once per `event_id` |
| GMAN cloud | the gateway URL you configured; `https` unless loopback | one record per request, API key auth, only with forwarding consent |
| Postgres | a database you run | batched `insert … on conflict (event_id) do nothing`; a rejected batch is halved until the bad row is isolated |

Delivery is at least once; every sink stores a record once by `event_id`.

## What's on disk

| Path | Holds | Kept |
|---|---|---|
| `bin/` | installed recorder versions, `current` symlink | until uninstall |
| `state/` | install manifest, recorded Node path, delivery target, daemon state | until uninstall |
| `journal/`, `raw/` | raw hook and telemetry payloads | 24 hours, removed whenever the recorder runs; all deleted on uninstall |
| `outbox/` | records waiting for delivery | until delivered, at most 7 days |
| `sessions/` | activity records (local sink) | until you delete them |
| `credentials.json` | GMAN cloud API key | until removed |
| `.env` | Postgres connection strings | until the sink is removed |

Directories are created `0700` and files `0600`. Files holding secrets are opened without following symlinks and
refused if their owner or mode is wrong.

## Trust boundaries

- **Loopback receiver:** reachable only from this machine, and only with the per-install secret.
- **Files:** owner-only permissions; settings edits are backed up and journaled so an interrupted install can be rolled
  forward or back.
- **Network:** the recorder connects only to the sinks you configured. Nothing is sent to GMAN unless you added a cloud
  key and gave consent.
- **Claude Code:** hooks always exit 0 and never write to stdout, so a recorder failure shows up as a gap in the record,
  not as a failed tool call.
