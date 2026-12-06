// `gman doctor` reports telemetry the receiver refused or deferred, from the daemon's outcome counters.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { telemetryOutcomeChecks } from "./doctor.ts";
import { recordTelemetryOutcome } from "../../../gman-hooks/src/capture/receiver-outcomes.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-doc-tel-"));
const DAY = 24 * 3600_000;
try {
  assert.deepStrictEqual(telemetryOutcomeChecks(root, 1_000), [], "nothing recorded: no lines");

  recordTelemetryOutcome(root, { outcome: "retry", kind: "otlp-logs", reason: "journal_busy" }, 1_000);
  let lines = telemetryOutcomeChecks(root, 2_000, "npx @gman-ai/recorder");
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].label, "telemetry retried");
  assert.match(lines[0].detail, /1 request\(s\) told to resend .* journal was busy/);
  assert.match(lines[0].fix!, /npx @gman-ai\/recorder restart/);
  assert.deepStrictEqual(telemetryOutcomeChecks(root, 1_000 + DAY + 1), [], "a retry older than a day is not reported");

  recordTelemetryOutcome(root, { outcome: "lost", kind: "otlp-logs", reason: "record_too_large", records: 2 }, 5_000);
  lines = telemetryOutcomeChecks(root, 10 * DAY);
  assert.strictEqual(lines.length, 1, "losses are reported however old");
  assert.strictEqual(lines[0].status, "warn");
  assert.strictEqual(lines[0].label, "telemetry lost");
  assert.match(lines[0].detail, /1 request\(s\), 2 record\(s\) refused since 1970-01-01T00:00:05Z/);
  assert.match(lines[0].detail, /single record larger than a journal frame/);
  console.log("doctor-telemetry: 9 checks passed");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
