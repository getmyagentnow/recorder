// Repository facts are read from .git on this machine and leave it only as keyed
// ids unless the user opts in. Exit codes and command categories ride along on
// tool calls; command text, the raw remote URL and the branch name do not.
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureService, DeliveryWorker, DurableOutbox, GatewaySink, LocalFileSink, appendRecord } from "../src";
import { loadRepoKey, makeRepoResolver, normalizeRemote, readGitFacts, repoRef } from "../src/capture/repo-info";
import { FakeIngest } from "./fake-ingest";

let dir: string;
beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-repo-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxy"; // token-shaped (secret check needs 20+ chars), not a real one
const HEX32 = /^[0-9a-f]{32}$/;

/** A minimal .git directory, written by hand: no git binary needed. */
function fakeRepo(root: string, opts: { head?: string; config?: string } = {}): string {
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "HEAD"), opts.head ?? "ref: refs/heads/feat/billing-export\n");
  if (opts.config !== undefined) fs.writeFileSync(path.join(root, ".git", "config"), opts.config);
  return root;
}
const ORIGIN = `[core]\n\tbare = false\n[remote "upstream"]\n\turl = git@code.example.com:other/fork.git\n[remote "origin"]\n\turl = https://dev:${TOKEN}@CODE.example.com:443/Acme/Api.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;

describe("normalizeRemote", () => {
  it.each([
    ["https://code.example.com/acme/api.git", "code.example.com/acme/api"],
    [`https://dev:${TOKEN}@CODE.example.com:443/Acme/Api.git`, "code.example.com/Acme/Api"],
    ["git@code.example.com:acme/api.git", "code.example.com/acme/api"],
    ["ssh://git@gitlab.example.com:2222/group/sub/proj.git", "gitlab.example.com/group/sub/proj"],
    ["https://dev.azure.com/org/proj/_git/repo?x=1#y", "dev.azure.com/org/proj/_git/repo"],
    ["/srv/git/internal.git", "internal"],
    ["file:///srv/git/internal.git", "internal"],
    ["../sibling", "sibling"],
    ["", undefined],
  ])("%s -> %s", (url, want) => {
    expect(normalizeRemote(url)).toBe(want);
  });
});

describe("readGitFacts", () => {
  it("finds the repository from a subdirectory and reads origin and the branch", () => {
    const root = fakeRepo(path.join(dir, "api"), { config: ORIGIN });
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    expect(readGitFacts(path.join(root, "src", "deep"))).toEqual({ root, remote: "code.example.com/Acme/Api", branch: "feat/billing-export" });
  });

  it("follows a worktree's .git file to its HEAD and the shared config", () => {
    const main = fakeRepo(path.join(dir, "main"), { config: ORIGIN });
    const wtGit = path.join(main, ".git", "worktrees", "wt");
    fs.mkdirSync(wtGit, { recursive: true });
    fs.writeFileSync(path.join(wtGit, "HEAD"), "ref: refs/heads/fix/x\n");
    fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
    const wt = path.join(dir, "wt");
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGit}\n`);
    expect(readGitFacts(wt)).toEqual({ root: wt, remote: "code.example.com/Acme/Api", branch: "fix/x" });
  });

  it("has no branch on a detached HEAD and no remote when none is configured", () => {
    const root = fakeRepo(path.join(dir, "local-only"), { head: "3f1c2a7e9b0d4c5e6f708192a3b4c5d6e7f80912\n", config: "[core]\n" });
    expect(readGitFacts(root)).toEqual({ root });
  });

  it("is undefined outside a repository, for a relative path, and never throws", () => {
    fs.mkdirSync(path.join(dir, "plain"));
    expect(readGitFacts(path.join(dir, "plain"))).toBeUndefined();
    expect(readGitFacts("relative/path")).toBeUndefined();
    expect(readGitFacts(path.join(dir, "does-not-exist"))).toBeUndefined();
    fs.mkdirSync(path.join(dir, "broken"));
    fs.writeFileSync(path.join(dir, "broken", ".git"), "not a gitdir line");
    expect(readGitFacts(path.join(dir, "broken"))).toBeUndefined();
  });
});

describe("repoRef and the repo key", () => {
  const key = Buffer.alloc(32, 7);
  const facts = { root: "/w/api", remote: "code.example.com/acme/api", branch: "main" };

  it("gives keyed 32-hex ids that are stable per key and differ across keys", () => {
    const a = repoRef(facts, key);
    expect(a.id).toMatch(HEX32);
    expect(a.branch_id).toMatch(HEX32);
    expect(repoRef(facts, key)).toEqual(a);
    expect(repoRef(facts, Buffer.alloc(32, 8)).id).not.toBe(a.id);
    expect(a).toMatchObject({ name: "code.example.com/acme/api", branch: "main" });
  });

  it("scopes branch ids to their repository", () => {
    expect(repoRef({ ...facts, remote: "code.example.com/acme/web" }, key).branch_id).not.toBe(repoRef(facts, key).branch_id);
  });

  it("uses the root path as identity without a remote, and its basename as the name", () => {
    const r = repoRef({ root: "/home/dev/scratch" }, key);
    expect(r).toEqual({ id: r.id, name: "scratch" });
    expect(r.branch_id).toBeUndefined();
  });

  it("keeps the id but drops a plain name that looks like a secret", () => {
    const r = repoRef({ ...facts, branch: `tmp-${TOKEN}` }, key);
    expect(r.branch).toBeUndefined();
    expect(r.branch_id).toMatch(HEX32);
  });

  it("creates the key once, 0600, and reuses it; GMAN_REPO_HASH_KEY overrides", () => {
    const state = path.join(dir, "state");
    const k1 = loadRepoKey(state, {})!;
    expect(k1).toHaveLength(32);
    expect(fs.statSync(path.join(state, "repo-key")).mode & 0o777).toBe(0o600);
    expect(loadRepoKey(state, {})!.equals(k1)).toBe(true);
    const shared = loadRepoKey(state, { GMAN_REPO_HASH_KEY: "team-wide-secret-value" })!;
    expect(shared.equals(k1)).toBe(false);
    expect(loadRepoKey(path.join(dir, "other"), { GMAN_REPO_HASH_KEY: "team-wide-secret-value" })!.equals(shared)).toBe(true);
    expect(loadRepoKey(state, { GMAN_REPO_HASH_KEY: "short" })!.equals(k1)).toBe(true); // too short to be a key: ignored
  });
});

describe("end to end: journal -> session.start and tool.call -> sinks", () => {
  const NS = "0123456789abcdef";
  const S = "33333333-3333-4333-9333-333333333333";
  const CMD = `python3 -c "print('zz-cmd-marker')"`;

  function capture(workerEnv: NodeJS.ProcessEnv) {
    const root = fakeRepo(path.join(dir, "proj"), { config: ORIGIN });
    const journal = path.join(dir, "journal", "records.log");
    const hook = (obj: Record<string, unknown>, at: number) =>
      appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify({ session_id: S, cwd: root, ...obj })), { originalBytes: 0, truncated: false, atMs: at });
    hook({ hook_event_name: "SessionStart", source: "startup" }, 1000);
    hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: CMD, description: "zz-desc-marker" } }, 1100);
    hook({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: CMD }, error: "Exit code 127\n/bin/bash: zz-err-marker", is_interrupt: false, duration_ms: 17 }, 1200);
    const svc = new CaptureService(journal, path.join(dir, "outbox"), path.join(dir, "state", "c.json"), {
      settlementMs: 1000,
      abandonmentMs: 600000,
      repoFor: makeRepoResolver(path.join(dir, "state"), workerEnv),
    });
    svc.rebuild();
    const items = svc.settle(10_000);
    return { items, svc };
  }

  async function deliver(items: Array<{ event_id: string; session_id: string; activity: unknown }>, workerEnv: NodeJS.ProcessEnv) {
    const fake = new FakeIngest();
    const gwOutbox = new DurableOutbox(path.join(dir, "gw-outbox"));
    const fileOutbox = new DurableOutbox(path.join(dir, "file-outbox"));
    for (const i of items) {
      gwOutbox.enqueue({ ...i, source_offsets: [0] }, 0);
      fileOutbox.enqueue({ ...i, source_offsets: [0] }, 0);
    }
    const local = new LocalFileSink(path.join(dir, "sessions"));
    const gw = new DeliveryWorker({ outbox: gwOutbox, sink: new GatewaySink({ baseUrl: "http://127.0.0.1:9999" }, fake.fetcher, workerEnv), rand: () => 0.5, stateFile: path.join(dir, "gw.json"), env: workerEnv });
    const fl = new DeliveryWorker({ outbox: fileOutbox, sink: local, rand: () => 0.5, stateFile: path.join(dir, "fl.json"), env: workerEnv });
    await gw.pump(0);
    await fl.pump(0);
    const sid = items[0].session_id;
    return { cloud: JSON.stringify(fake.posts), posts: fake.posts, localText: fs.readFileSync(local.fileFor(sid), "utf8") };
  }

  it("attaches session.repo and carries exit code and category", () => {
    const { items } = capture({});
    const start = items.map((i) => i.activity as any).find((a) => a.activity_type === "session.start");
    expect(start.session.repo).toMatchObject({ name: "code.example.com/Acme/Api", branch: "feat/billing-export" });
    expect(start.session.repo.id).toMatch(HEX32);
    const call = items.map((i) => i.activity as any).find((a) => a.activity_type === "tool.call");
    expect(call.tool).toMatchObject({ name: "Bash", exit_code: 127, command_category: "script" });
  });

  it("by default the cloud gets ids only; the local sink keeps the names", async () => {
    const { items } = capture({});
    const { cloud, posts, localText } = await deliver(items, {});
    const start = posts.find((p) => p.activity.activity_type === "session.start")!.activity;
    expect(Object.keys(start.session.repo).sort()).toEqual(["branch_id", "id"]);
    for (const bad of ["Acme", "Api", "billing-export", TOKEN, "code.example.com", "zz-cmd-marker", "zz-desc-marker", "zz-err-marker", "python3", "Exit code", dir]) {
      expect(cloud.includes(bad), `cloud record leaked: ${bad}`).toBe(false);
    }
    expect(posts.find((p) => p.activity.activity_type === "tool.call")!.activity.tool).toMatchObject({ exit_code: 127, command_category: "script" });
    expect(localText).toContain("code.example.com/Acme/Api");
    expect(localText).toContain("feat/billing-export");
    expect(localText).not.toContain(TOKEN);
    expect(localText).not.toContain("zz-cmd-marker");
  });

  it("GMAN_PLAIN_REPO_NAMES=1 sends the names, never the credentials in the remote URL", async () => {
    const env = { GMAN_PLAIN_REPO_NAMES: "1" };
    const { items } = capture(env);
    const { cloud, posts } = await deliver(items, env);
    const start = posts.find((p) => p.activity.activity_type === "session.start")!.activity;
    expect(start.session.repo).toMatchObject({ name: "code.example.com/Acme/Api", branch: "feat/billing-export" });
    expect(cloud).not.toContain(TOKEN);
    expect(cloud).not.toContain("dev:");
    expect(cloud).not.toContain("zz-cmd-marker");
  });

  it("delivery never modifies the record it was handed", async () => {
    const { items } = capture({});
    await deliver(items, {});
    const start = items.map((i) => i.activity as any).find((a) => a.activity_type === "session.start");
    expect(start.session.repo.name).toBe("code.example.com/Acme/Api");
  });

  it("without a git work tree there is no session.repo", () => {
    const journal = path.join(dir, "journal2", "records.log");
    fs.mkdirSync(path.join(dir, "not-a-repo"));
    appendRecord(journal, NS, "hook", Buffer.from(JSON.stringify({ session_id: S, cwd: path.join(dir, "not-a-repo"), hook_event_name: "SessionStart", source: "startup" })), { originalBytes: 0, truncated: false, atMs: 1000 });
    const svc = new CaptureService(journal, path.join(dir, "outbox2"), path.join(dir, "state2", "c.json"), { settlementMs: 1000, abandonmentMs: 600000, repoFor: makeRepoResolver(path.join(dir, "state2"), {}) });
    svc.rebuild();
    const start = svc.settle(10_000).map((i) => i.activity as any).find((a) => a.activity_type === "session.start");
    expect(start.session.repo).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "state2", "repo-key"))).toBe(false); // no key until a repository is seen
  });
});
