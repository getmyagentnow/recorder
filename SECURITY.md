# Security

## Reporting a vulnerability

Email founder@getmyagentnow.com with "security" in the subject. Please don't post details anywhere public until a fix
is released.

Include what you found, how to reproduce it, the recorder version (`gman --version`) and your OS and Node version.
You'll get an acknowledgement within 3 business days and a fix or a plan within 30 days. Fixes go out as a patch
release and are listed in CHANGELOG.md.

## Supported versions

Only the latest published version gets fixes. While the version is 0.x, upgrade to the newest release to get them.

## What the recorder stores and where

Knowing this helps judge whether something is a vulnerability:

- Everything lives under `~/.gman`, readable only by you (directories 0700, files 0600).
- The raw journal holds what Claude Code's hooks and telemetry send, which can include prompts, commands, file
  contents and tool output. It never leaves the machine. Processed payloads older than 24 hours are deleted whenever
  the recorder runs, and all of them are deleted when `gman uninstall` removes the recorder. Telemetry is enabled in
  user settings, so payloads from projects that weren't set up arrive too; they produce no records and are deleted the
  same way.
- Records sent anywhere (local session files, GMAN cloud, your own Postgres) carry event types, tool names (and MCP
  server names), the file or directory a file tool worked on (as a path relative to the project, or only the file name
  when it's outside the project), model names, token counts and cost, timings, status, subagent types, and session and
  tool-call ids. Prompt text, file contents, commands, search patterns and command output are not part of them.
- The cloud API key is kept in `~/.gman/credentials.json` (0600). Postgres connection strings are kept in
  `~/.gman/.env` (0600), which the recorder refuses to read if another user can access it. Neither is printed or
  logged.
- Telemetry from Claude Code goes to a receiver on 127.0.0.1 that requires a per-install secret header.
- Hooks always exit 0, so the recorder can't block or change what Claude Code does.

The package has no install scripts and no runtime dependencies; third-party code is bundled and listed in
THIRD-PARTY-NOTICES.md.
