#!/usr/bin/env node
// Reference check: run the same captured raw records (hook payloads + OTLP
// bodies, as journaled by a real session) through two recorder builds and diff
// the gman.activity.v1 records each produces. Used to show that a new build
// changes nothing about normalization: any difference must be explained, not
// absorbed by editing a test.
//
// Usage:
//   node tests/replay/compare-paths.mjs <captured GMAN_HOME> <bundle A> <bundle B> [--out report.json]
// The captured home is only read; each build replays into its own temp copy.
// Raw captures contain real session content: keep them out of the repo.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert";

const [src, bundleA, bundleB] = process.argv.slice(2);
const outIdx = process.argv.indexOf("--out");
if (!src || !bundleA || !bundleB) {
  console.error("usage: compare-paths.mjs <captured GMAN_HOME> <bundle A> <bundle B> [--out report.json]");
  process.exit(2);
}

function replay(bundle, label) {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `gman-replay-${label}-`)), ".gman");
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(path.join(root, "journal"), { mode: 0o700 });
  fs.mkdirSync(path.join(root, "state"), { mode: 0o700 });
  for (const f of fs.readdirSync(path.join(src, "journal"))) {
    if (/^records\.log(\.\d{4})?$/.test(f)) fs.copyFileSync(path.join(src, "journal", f), path.join(root, "journal", f));
    fs.chmodSync(path.join(root, "journal", f), 0o600);
  }
  fs.copyFileSync(path.join(src, "node-seed"), path.join(root, "node-seed"));
  fs.chmodSync(path.join(root, "node-seed"), 0o600);
  // Settle everything now: abandonment/settlement windows are driven by the
  // pipeline's clock, so a drain finalizes every bucket the journal produced.
  const out = execFileSync(process.execPath, [bundle, "pipeline", "--drain"], { env: { PATH: process.env.PATH, HOME: path.dirname(root), GMAN_HOME: root, GMAN_NO_AUTOSTART: "1" }, encoding: "utf8", timeout: 120_000 });
  const acts = new Map();
  for (const line of fs.readFileSync(path.join(root, "outbox", "outbox.log"), "utf8").split("\n")) {
    if (!line) continue;
    const o = JSON.parse(line);
    if (o.t === "enqueue") acts.set(o.item.event_id, o.item.activity);
  }
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
  return { acts, out: out.trim() };
}

const A = replay(bundleA, "a");
const B = replay(bundleB, "b");
const ids = [...new Set([...A.acts.keys(), ...B.acts.keys()])].sort();
const onlyA = ids.filter((i) => !B.acts.has(i));
const onlyB = ids.filter((i) => !A.acts.has(i));
const differing = [];
for (const id of ids) {
  if (!A.acts.has(id) || !B.acts.has(id)) continue;
  try {
    assert.deepStrictEqual(A.acts.get(id), B.acts.get(id));
  } catch (e) {
    differing.push({ event_id: id, activity_type: A.acts.get(id).activity_type, diff: String(e.message).slice(0, 2000) });
  }
}
const byType = (m) => [...m.values()].reduce((acc, a) => ((acc[a.activity_type] = (acc[a.activity_type] ?? 0) + 1), acc), {});
const report = {
  a: { bundle: bundleA, activities: A.acts.size, by_type: byType(A.acts), pipeline: A.out },
  b: { bundle: bundleB, activities: B.acts.size, by_type: byType(B.acts), pipeline: B.out },
  only_in_a: onlyA,
  only_in_b: onlyB,
  differing,
  identical: onlyA.length === 0 && onlyB.length === 0 && differing.length === 0,
};
if (outIdx > 0) fs.writeFileSync(process.argv[outIdx + 1], JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ...report, differing: differing.map((d) => ({ event_id: d.event_id, activity_type: d.activity_type })) }, null, 2));
process.exit(report.identical ? 0 : 1);
