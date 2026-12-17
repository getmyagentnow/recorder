# @gman-ai/recorder

Records what your coding agents do in your projects (tool calls, model calls, subagents, failures) as structured,
metadata-only evidence you can review afterwards. It also records where the record has gaps, instead of hiding them.

Supported agents: Claude Code today. More coding agents are coming; each is added as an adapter, and requests are
welcome as issues.

## Quickstart

1. In your project: `npx -y @gman-ai/recorder init`
2. Use Claude Code there as usual.
3. See what it did: `npx @gman-ai/recorder last`

That's it. No account is needed; by default everything stays on your machine under `~/.gman`.

Requires Node 22, 24 or 26 and Claude Code on macOS, Linux or WSL. Native Windows isn't supported yet. Tested with
Claude Code 2.1.303 through 2.1.337; anything the recorder doesn't recognize from another version is recorded as a
gap, not guessed.

Status: 0.x. Usable, but the command line and the record format can still change between minor versions; changes are
listed in CHANGELOG.md.

## What `init` changes

- **Your project's `.claude/settings.local.json`:** seven capture hooks (SessionStart, SessionEnd, PreToolUse,
  PostToolUse, PostToolUseFailure, SubagentStart, SubagentStop). They run in the background and always exit
  successfully, so they never block or fail a tool call. The hook commands name paths on your machine, so they go in
  your local settings file rather than the shared `.claude/settings.json`, which `init` never touches. If git
  doesn't ignore the local file in your repository, `init` says so.
- **Your user settings, `~/.claude/settings.json`:** seven `env` entries that send Claude Code's own telemetry
  (logs only) to a receiver on `127.0.0.1`. One of them is a random secret the receiver checks, so only Claude Code
  on this machine can send to it; it isn't an account credential, and `uninstall` removes it. Claude Code only
  accepts telemetry settings from user or managed settings, not from a project, so telemetry from your other
  projects reaches the receiver too. It produces no records: GMAN keeps telemetry only for sessions in projects you
  ran `init` in, and the raw payloads are deleted with the rest of the journal. To leave your user settings alone,
  use `init --no-otel`: tool calls are still recorded from hooks, but model calls, tokens and cost are not.
  If telemetry is already configured (in your shell, your user settings, or by your organization through managed
  settings, a `managed-settings.d` file, a macOS profile or server-pushed settings), `init` leaves it alone and
  captures from hooks only.
- **`~/.gman`:** the recorder itself, which starts when a hook first needs it and stops after an hour idle.

The recorder makes no model calls of its own, so it adds nothing to your Claude usage. It only reads what Claude
Code already reports.

Every edit keeps your formatting and is backed up first. Run `init` again at any time; it changes nothing
that is already right.

To update, run `npx -y @gman-ai/recorder@latest init` in any enrolled project. One recorder serves all of them, and
your recorded sessions and settings stay as they are.

## Commands

| Command | What it does |
| --- | --- |
| `gman init [--user] [--no-otel]` | Set up this project (`--user`: all projects; `--no-otel`: hooks only). |
| `gman last [--md \| --json]` | The latest session in your terminal: what to review first, what failed, what changed, model calls and cost. `--md` prints a note for a PR description. |
| `gman open [session]` | Write a session to a single HTML file and open it. |
| `gman doctor [--verbose]` | Check hooks, telemetry, the recorder and delivery. Prints a fix for each problem and exits 1 if anything fails. |
| `gman status` | One-screen summary. |
| `gman sinks list \| add \| remove \| migrate` | Where records go: local files, GMAN cloud, your own Postgres, several at once. |
| `gman uninstall [--all] [--purge]` | Remove GMAN from this project (`--all`: everywhere). Files you haven't edited since go back byte-for-byte; otherwise only GMAN's entries are removed. When the recorder itself goes, raw hook and telemetry payloads are deleted; recorded sessions are kept unless you add `--purge`. |

After `npx`, run commands as `npx @gman-ai/recorder <command>`, or install the `gman` command with
`npm i -g @gman-ai/recorder`.

## What is recorded

Activity records follow the `gman.activity.v1` contract: event types, tool names (and MCP server names), the file or
directory a file tool worked on (as a path relative to the project, or only the file name when it's outside the
project), model names, token counts and cost, timings, status, subagent types, and session and tool-call ids. Shell
commands carry their exit code and what kind of command ran (test, build, lint and so on, worked out on your machine).
In the local session files only, a call is also flagged when it is worth a look before you merge: a recursive delete,
dropped database data, a force push, discarded git changes, a write outside the repo, or an edit to secrets, CI or auth
files. Deleting common build output or temp files isn't flagged. The flags are prompts to look, not a complete list of risks.
Each session carries keyed ids for its git repository and branch; the names stay in the local files unless you set
`GMAN_PLAIN_REPO_NAMES=1`. Each record also says which source (hook, telemetry, or both) it came from. Prompt text, file
contents, commands, search patterns and command output are not part of them.

The recorder's local journal under `~/.gman` keeps the raw hook and telemetry payloads it received, which can include
that content. They never leave your machine. Processed payloads are deleted after 24 hours whenever the recorder runs,
and all of them are deleted when `gman uninstall` removes the recorder.

## Your own Postgres (optional)

Send the same records to a Postgres database you run, alongside local files or GMAN cloud:

```bash
gman sinks add postgres pg-main     # paste the connection string; it's saved to ~/.gman/.env (0600)
gman sinks migrate pg-main          # or print the SQL for your DBA: gman sinks sql pg-main
```

Each destination is independent: if the database is down, the others keep receiving and its records wait until it's
back. Views for a session timeline, per-session totals and tool failures come with the schema; see
`docs/postgres.md`, which ships in the package (on npmjs.com, under the Code tab).

## Sending sessions to GMAN cloud (optional)

Create a key at https://getmyagentnow.com/cockpit/dev/keys, then run `gman init --cloud` and paste it.
`gman status` prints the link to your latest session.

## Security and license

To report a vulnerability, see SECURITY.md (it ships in the package). Changes are listed in CHANGELOG.md.
MIT licensed; bundled third-party code is listed in THIRD-PARTY-NOTICES.md.
