# gman-hooks

Internal library, bundled into [`@gman-ai/recorder`](../gman-recorder) and not published on its own.

It holds the recorder's capture and delivery runtime:

- the hook writer (`gman hook <event>` reads stdin, appends one journal frame, exits 0);
- the loopback OTLP receiver, the append-only journal with its directory lock, and the raw store;
- the finality engine, which groups records by explicit ids and hands finished groups to `gman-activity-core`;
- the outbox with per-sink delivery progress, and the sinks (local files, GMAN cloud gateway, Postgres);
- daemon lifecycle (single instance, heartbeat) and the status checks behind `gman doctor`.

See [ARCHITECTURE.md](../gman-recorder/ARCHITECTURE.md) for how these fit together.

## Tests

```bash
cd ../gman-activity-core && npm ci && npm run build
cd ../gman-hooks && npm ci && npm run build && npm test
```

Some tests spawn the built output, so build before testing. The Postgres sink tests run against each database listed in
`GMAN_TEST_PG_URLS` (comma-separated; use disposable ones) and skip when it is unset.
