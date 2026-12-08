# Design decisions

The calls that shape the recorder, what each one costs, and what was rejected. [ARCHITECTURE.md](../ARCHITECTURE.md)
describes how the pieces fit; this file says why they are that shape.

## 1. Capture raw, normalize later

Hooks append the event JSON to a local journal and exit. All interpretation (joining, classification, stripping)
happens later in the daemon, from the journal.

**Why:** a hook runs inside the agent's tool loop, so it has to be fast and can't fail. Keeping it to "read stdin,
append one frame, exit 0" also means a change to the record format never touches the hooks users already have
installed. Re-running normalization over the same journal produces the same records with the same ids.

**Cost:** the journal holds unstripped content for up to 24 hours, so it gets owner-only permissions, a time and size
cap, and never leaves the machine.

**Rejected:** normalizing in the hook. That would be faster to first record, but every format change would mean
re-installing hooks, and any bug in the normalizer would land in the agent's critical path.

## 2. Join hook and telemetry evidence by identifier, never by time

A tool call seen by both a hook and Claude Code's telemetry becomes one record when the `tool_use_id` matches. Events
are grouped only by explicit ids: session, tool use, request.

**Why:** timestamp proximity joins look right in demos and fail under concurrency: parallel tool calls, subagents, two
sessions in one project. An id join is either right or absent, and an absent join is visible in the record as
single-source evidence.

**Cost:** an event without an id stays unjoined. The record says which channel it came from instead of guessing.

## 3. Content stays on the machine; records are an allowlist

Records keep event type, tool name, timings, status, tokens, cost, model, a command category and exit code, and
project-relative paths. Prompts, command text, file contents and tool output are never copied in. Repository and branch
names are HMAC-hashed with a per-machine key before they reach any shared sink.

**Why:** a recorder that ships code to a vendor is a non-starter for most teams. An allowlist fails closed: a new field
in Claude Code's payload stays out until someone decides it belongs in.

**Cost:** some questions ("what did the failing command print?") can only be answered locally, from the journal, while
it's still there.

**Rejected:** a denylist with secret scanning. It fails open: one missed pattern and content leaks.

## 4. Telemetry at user level, scope enforced by the recorder

Claude Code only accepts OTel exporter settings in user settings, so telemetry is enabled machine-wide. The recorder
keeps a session only if it also produced hook records, and hooks exist only in enrolled projects.

**Why:** there's no project-level alternative on current Claude Code (it ignores telemetry variables in project and
local settings). Filtering in the recorder turns a machine-wide switch back into per-project capture.

**Cost:** sessions from other projects reach the loopback receiver and sit in the raw store until they age out. They
never produce records.

If OTel is already configured on the machine, by the user or by managed settings, `init` installs hooks only and leaves
the existing collector alone.

## 5. No OS service; hooks start the daemon

There's no launchd, systemd or Windows service. If the daemon isn't running, the next hook starts it in the background,
at most once every 30 seconds, and doesn't wait. The daemon exits when it has been idle with nothing left to deliver.

**Why:** nothing to install with elevated rights, nothing running when you're not using an agent, nothing for endpoint
security to flag, and nothing extra to remove on uninstall.

**Cost:** telemetry sent while the daemon was down is lost. Hook evidence never is, because hooks write the journal
directly. `gman doctor` reports the downtime windows rather than hiding them.

## 6. At-least-once delivery, idempotent sinks

Finalized records go into a durable outbox with one delivery slot per sink. Each record's `event_id` is derived from its
source identifiers, and every sink stores a record once by that id: the local files, Postgres
(`on conflict (event_id) do nothing`) and the GMAN gateway.

**Why:** exactly-once delivery across a network isn't available, and pretending otherwise produces silent duplicates.
At-least-once plus deterministic ids gives the same result: nothing lost, nothing counted twice, and safe retries after
any crash.

**Cost:** every new sink has to be idempotent by `event_id`. That's the contract a sink signs up for.

## 7. Uninstall restores exact bytes

`init` saves the original bytes and a post-install fingerprint of every settings file it touches. If a file still
matches the fingerprint at uninstall, the original bytes come back exactly. If the user edited it since, only GMAN's own
keys and hooks are removed, with their formatting preserved. Symlinked settings files (common with dotfiles repos) are
edited through the link, and the link is kept.

**Why:** a tool that edits `~/.claude/settings.json` has to be trivially reversible, or people won't try it.

## 8. One bundled file, no runtime dependencies, provenance on every release

The published package is a single esbuild bundle with zero runtime dependencies and no install scripts. Releases are
published from CI through npm trusted publishing (OIDC) with provenance, from a tag, behind a protected environment.

**Why:** the recorder runs inside every coding session and touches agent settings. Its supply chain has to be small
enough to audit in one sitting. With trusted publishing there is no long-lived npm token to steal.

**Cost:** dependencies are bundled and pinned, so updating one means a release.
