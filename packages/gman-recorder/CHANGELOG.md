# Changelog

All notable changes to `@gman-ai/recorder`. Versions follow [semver](https://semver.org). While the version is 0.x,
a minor release (0.1 → 0.2) may include breaking changes; a patch release (0.1.0 → 0.1.1) never does.

What counts as breaking: removing or renaming a command or flag, changing the format of `~/.gman/sinks.json`, the
`gman.activity.v1` record, or the Postgres schema in a way that existing data, queries or configs stop working.
Postgres migrations are append-only, so new versions add to the schema and never rewrite it.

## [Unreleased]

## [0.3.0] - 2026-12-17

- `gman last` starts with what to review: recursive deletes, dropped database data, force pushes, discarded git
  changes, writes outside the repo, and edits to secrets, CI or auth files. `--md` puts them at the top of the PR note
  and `gman open` marks them in the timeline. They are worked out on your machine and kept only in the local session
  files; records sent to GMAN cloud or your Postgres are unchanged.

## [0.2.1] - 2026-12-16

- Running `init` over an older version now updates it in place. Before, it stopped with "active version ... differs".
  From 0.1.0 or 0.2.0: `npx -y @gman-ai/recorder@latest init` in any enrolled project. Sessions, settings and pending
  deliveries are kept.
- GMAN cloud: records are sent up to 100 per request instead of one, so a busy session reaches the cockpit much
  sooner. With a gateway that doesn't take batches, the recorder sends records one at a time as before.
- `gman last` and `--md` show what kind of command failed and how it exited ("script · exit 127"), and whether a
  test, typecheck or build ran after the last file edit ("tests and build passed after the last edit", "untested
  after the last edit"). Sessions recorded before 0.2.0 read as before.
- Records now carry `provenance.normalizer_version` 0.2.0. Surfaces use it to tell sessions that record command
  categories and exit codes from older ones, so a session that only edited files reads "untested" rather than
  nothing.

## [0.2.0] - 2026-12-08

- Bash calls record their exit code and what kind of command ran (test, typecheck, lint, build, install, git,
  script, file, other). The kind is worked out on your machine; the command text still never leaves it.
- Sessions record the git repository and branch they started in, as keyed ids. Names are kept in the local session
  files and sent elsewhere only with `GMAN_PLAIN_REPO_NAMES=1`. `GMAN_REPO_HASH_KEY` groups ids across machines.
- Postgres: migration 0004 adds `exit_code` and `command_category` to `gman.tool_calls` and `gman.session_timeline`,
  and `repo_id`, `repo`, `branch_id`, `branch` and `test_runs` to `gman.sessions`. Records keep arriving before you
  migrate (the table is unchanged); run `gman sinks migrate <id>` to get the new columns. `gman sinks list` says when a
  schema is behind.
- `gman last`: the newest session in the terminal (failures, files changed, model calls, cost). `--md` prints a
  note for a PR description, `--json` the same as data. `init` now suggests it as the next step.
- `gman doctor`: plain-language checks with a fix under each problem. The low-level state lines moved to
  `gman doctor --verbose`.

## [0.1.0] - 2026-12-06

First release.

- `gman init`: one command sets up hooks for a project (in its `.claude/settings.local.json`) and Claude Code's
  telemetry, checks it, and starts recording. `gman doctor` checks everything with a fix for each problem;
  `gman uninstall` restores the files it changed and deletes the raw payloads.
- The recorder starts itself from the hooks when needed and stops after an idle hour. Time it was down is reported.
- `gman open`: a local, self-contained viewer for a recorded session.
- Optional GMAN cloud delivery (`gman init --cloud`).
- Optional delivery to your own Postgres, alongside the others (`gman sinks`), with numbered migrations and SQL views.
