# GMAN recorder

Records what your coding agents do in your projects (tool calls, model calls, subagents, failures, and where the
record has gaps) as activity records without prompt text, file contents or command output. Keep them on your machine,
send them to your own Postgres, or send them to GMAN cloud.

**Supported agents:** Claude Code today, with more coding agents to come. Capture is built around per-agent adapters
(`packages/gman-activity-core/src/adapters/`), so adding an agent means adding an adapter, not changing the pipeline.
If there's an agent you want supported, open a feature request.

Status: 0.x, early. See [CHANGELOG.md](packages/gman-recorder/CHANGELOG.md).

```bash
npx -y @gman-ai/recorder init
```

Usage, commands and what gets recorded: [packages/gman-recorder/README.md](packages/gman-recorder/README.md).
How it works: [packages/gman-recorder/ARCHITECTURE.md](packages/gman-recorder/ARCHITECTURE.md).
Why it is built this way: [packages/gman-recorder/docs/decisions.md](packages/gman-recorder/docs/decisions.md).
Writing to your own database: [packages/gman-recorder/docs/postgres.md](packages/gman-recorder/docs/postgres.md).

## What's here

| Package | What it does |
|---|---|
| [`packages/gman-recorder`](packages/gman-recorder) | The `gman` command and the background recorder. This is what's published to npm, as one bundled file with no runtime dependencies. |
| [`packages/gman-hooks`](packages/gman-hooks) | Capture and delivery: the journal, finality, the durable outbox, and the file, gateway and Postgres sinks. |
| [`packages/gman-activity-core`](packages/gman-activity-core) | Turns raw Claude Code hook and telemetry records into `gman.activity.v1` records, stripping content on the way. Pure and deterministic. |

Only `@gman-ai/recorder` is published; the other two are bundled into it.

## Build and test

Node 22 or later.

```bash
cd packages/gman-activity-core && npm ci && npm run build && npm test
cd ../gman-hooks && npm ci && npm run build && npm test
cd ../gman-recorder && npm ci && npm run build && npm test
```

The Postgres sink tests run when `GMAN_TEST_PG_URLS` lists one or more throwaway databases, for example
`postgres://postgres:pw@127.0.0.1:5432/test`. Two end-to-end tests in `packages/gman-recorder/tests` need the GMAN
gateway, which isn't in this repository, and skip without it.

## Security, license, contributing

Report vulnerabilities as described in [SECURITY.md](SECURITY.md). MIT licensed, see [LICENSE](LICENSE). See
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

GMAN cloud (the hosted gateway and dashboard) is a separate service and isn't part of this repository.
