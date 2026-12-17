// Risk flags from raw hook payloads: attached to the local session file, never to anything another sink gets.
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CaptureService, DeliveryWorker, DurableOutbox, GatewaySink, LocalFileSink, appendRecord } from "../src";
import { repoPaths } from "../src/capture/repo-info";
import { FakeIngest } from "./fake-ingest";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.homedir(), ".gman-flags-test-")))); // not under a temp directory: those are never flagged
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SID = "11111111-1111-4111-8111-111111111111";

it("flags stay in the local session file; the gateway gets the same record as before", async () => {
  const repo = path.join(dir, "app");
  const cwd = path.join(repo, "packages", "web");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const journal = path.join(dir, "journal", "records.log");
  const calls: Array<[string, string, Record<string, unknown>, string[] | undefined]> = [
    ["t1", "Bash", { command: "git push --force origin canary-branch" }, ["force_push"]],
    ["t2", "Bash", { command: "npm test" }, undefined],
    ["t3", "Edit", { file_path: path.join(repo, ".github/workflows/ci.yml") }, ["edits_ci"]],
    ["t4", "Write", { file_path: path.join(dir, "elsewhere.txt") }, ["writes_outside_repo"]],
    ["t5", "Edit", { file_path: path.join(repo, "src/a.ts") }, undefined],
  ];
  let at = 1000;
  const hook = (o: Record<string, unknown>) => appendRecord(journal, "0123456789abcdef", "hook", Buffer.from(JSON.stringify({ session_id: SID, cwd, ...o })), { originalBytes: 0, truncated: false, atMs: at++ });
  for (const [id, tool_name, tool_input] of calls) {
    hook({ hook_event_name: "PreToolUse", tool_name, tool_use_id: id, tool_input });
    hook({ hook_event_name: "PostToolUse", tool_name, tool_use_id: id, tool_input, tool_response: {} });
  }
  const svc = new CaptureService(journal, path.join(dir, "cap"), path.join(dir, "state", "c.json"), { settlementMs: 1000, abandonmentMs: 600000, repoPathsFor: repoPaths, home: os.homedir() });
  svc.rebuild();
  const items = svc.settle(60_000);
  // Queued beside the record, so an older version delivering this outbox has nothing to send.
  expect(items.map((i) => i.flags)).toEqual(calls.map((c) => c[3]));
  for (const i of items) expect("flags" in ((i.activity as any).tool ?? {})).toBe(false);

  const outbox = new DurableOutbox(path.join(dir, "outbox"), { sinks: ["cloud", "file"] });
  for (const i of items) outbox.enqueue(i, 0);
  const fake = new FakeIngest({ batch: true });
  const env = { GMAN_PLAIN_REPO_NAMES: "1" }; // opting in to repository names doesn't opt in to flags
  const local = new LocalFileSink(path.join(dir, "sessions"), "file");
  await new DeliveryWorker({ outbox: outbox.forSink("cloud"), sink: new GatewaySink({ baseUrl: "http://127.0.0.1:9999" }, fake.fetcher, env), rand: () => 0.5, stateFile: path.join(dir, "c.json"), env }).pump(0);
  await new DeliveryWorker({ outbox: outbox.forSink("file"), sink: local, rand: () => 0.5, stateFile: path.join(dir, "f.json"), env }).pump(0);

  const kept = fs.readFileSync(local.fileFor(SID), "utf8");
  const byId = new Map(kept.split("\n").filter(Boolean).map((l) => JSON.parse(l).activity).map((a: any) => [a.correlation?.tool_use_id, a]));
  for (const [id, , , want] of calls) expect(byId.get(id)?.tool.flags, id).toEqual(want);

  expect(fake.posts).toHaveLength(items.length);
  for (const p of fake.posts) {
    expect("flags" in (p.activity.tool ?? {})).toBe(false);
    const { flags: _flags, ...tool } = byId.get(p.activity.correlation.tool_use_id).tool;
    expect(p.activity.tool).toEqual(tool); // nothing else differs
  }
  for (const text of [kept, JSON.stringify(fake.posts)]) {
    expect(text).not.toContain("canary-branch");
    expect(text).not.toContain(dir);
  }
});

it("the same repository reached by a symlink or another worktree isn't outside", () => {
  const app = path.join(dir, "app");
  const wt = path.join(dir, "wt");
  fs.mkdirSync(path.join(app, ".git", "worktrees", "wt"), { recursive: true });
  fs.mkdirSync(path.join(app, "src"));
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(app, ".git", "worktrees", "wt", "commondir"), "../..\n");
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(app, ".git", "worktrees", "wt")}\n`);
  fs.symlinkSync(app, path.join(dir, "link"));
  fs.mkdirSync(path.join(dir, "other", ".git"), { recursive: true });
  for (const from of [app, wt, path.join(dir, "link")]) {
    const r = repoPaths(from)!;
    expect(r.root).toBe(from);
    for (const to of [app, wt, path.join(dir, "link")]) expect(r.inRepo(path.join(to, "src/new/deep/a.ts"))).toBe("/src/new/deep/a.ts");
    for (const to of [app, wt, path.join(dir, "link")]) expect(r.inRepo(to)).toBe("/");
    expect(r.inRepo(path.join(dir, "other/a.ts"))).toBeUndefined();
    expect(r.inRepo(path.join(dir, "loose.ts"))).toBeUndefined();
  }
  expect(repoPaths(dir)).toBeUndefined();
});
