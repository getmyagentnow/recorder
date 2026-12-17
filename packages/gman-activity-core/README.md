# gman-activity-core

Internal library, bundled into [`@gman-ai/recorder`](../gman-recorder) and not published on its own.

It turns captured Claude Code data (OTLP/HTTP JSON logs and trace spans, and hook payloads) into metadata-only
`gman.activity.v1` records. It is pure: no I/O, no clock, no randomness, so the same input always gives the same output
in any order.

- Adapters in `src/adapters/claude-code-2.1/` parse the shapes Claude Code 2.1 emits. Anything unrecognized becomes an
  `unsupported` or `capture.gap` record rather than a guess.
- Tool records are joined only by `tool_use_id`; trace spans only enrich through explicit identifiers. Nothing is
  joined by timing.
- Output is an allowlist. Prompts, command text, tool output, error text and user or organization identity never
  appear; file tools carry a project-relative path or a file name. Remaining strings are length-capped and redacted if
  they look like secrets.
- `riskFlags` (`src/normalize/risk-flags.ts`, table-tested in `test/risk-flags.test.ts`) says why a tool call is worth
  a look. The recorder queues the result beside the record and adds it as `tool.flags` (`withRiskFlags`) only to what it
  writes to local session files.
- Bash calls carry `tool.command_category`, classified from the command text by `src/normalize/command-category.ts`
  (table-tested in `test/command-category.test.ts`), and `tool.exit_code` when Claude Code reported one and it is the
  status of the command the category describes. The command text itself stays out.
- `session.repo` (`id`, `branch_id`, and optionally `name`, `branch`) is defined here but filled in by the recorder,
  which reads `.git`; this library does no I/O. `withoutPlainRepoNames` is the projection sinks off the machine get.
- `event_id`s are derived from source identifiers. Data errors never throw: bad input is quarantined and counted in
  each session's report.

```ts
import { ingestCapture, normalizeAll } from "@gman-ai/activity-core";

const records = ingestCapture(rawBody, { capture_id: "otel-logs-02", source_kind: "otlp-logs" }); // size caps before parsing
const { sessions } = normalizeAll(records);
```

`src/summary/` derives the `gman.summary.v1` per-session summary from normalized records.

## Tests

```bash
npm ci && npm test
```

The fixtures in `test/fixtures/` are captured Claude Code sessions (mostly a scripted probe) with identities and paths
replaced (`SANITIZED`, `user@example.com`, `/PROBE/project`) or dropped. `probe-samples/` is pinned by `CHECKSUMS.json`.
`examples/normalized-session.json` is the golden output of `test/e2e-session.test.ts`; regenerate it with
`UPDATE_GOLDEN=1 npx vitest run test/e2e-session.test.ts` when a change to normalization is intended.
