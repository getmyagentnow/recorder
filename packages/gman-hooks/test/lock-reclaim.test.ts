// Abandoned-lock reclaim can't let two processes in: the journal/writer directory lock and the daemon singleton.
//
// The race being closed: A and B both judge the same lock abandoned; A removes it and takes a fresh one; B, acting
// on its earlier look, removes A's fresh lock and takes it too. proper-lockfile's stale reclaim let that happen
// (seen as an intermittent overlap in durability-lock.test.ts), and so did the old daemon singleton.

import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireDirLock, acquireSingleton, clearReclaimKeys, dirLockPath, isDirLockHeld, lockGeneration, reclaimAbandoned, SingletonLockError } from "../src";

const DIST = JSON.stringify(path.join(__dirname, "..", "dist", "index.js"));
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gman-lock-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOUR_AGO = () => Date.now() / 1000 - 3600;
const run = (script: string, args: string[]) =>
  new Promise<number>((resolve) => spawn(process.execPath, [script, ...args], { stdio: "ignore" }).on("close", (c) => resolve(c ?? 1)));
const events = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

/**
 * Every [enter, exit] interval, sorted by enter; returns the overlapping pairs. Times are the system-wide monotonic
 * clock (process.hrtime, microseconds): the wall clock can step backwards, as it does by tens of milliseconds in a
 * loaded Docker VM, which makes serialized sections look overlapped.
 */
function overlaps(evs: any[]): string[] {
  const iv = new Map<string, { a?: number; b?: number }>();
  for (const e of evs) {
    const x = iv.get(e.id) ?? {};
    if (e.p === "in") x.a = e.t;
    if (e.p === "out") x.b = e.t;
    iv.set(e.id, x);
  }
  const xs = [...iv.entries()].filter(([, v]) => v.a !== undefined && v.b !== undefined).sort((p, q) => p[1].a! - q[1].a!);
  const out: string[] = [];
  for (let i = 1; i < xs.length; i++) if (xs[i][1].a! < xs[i - 1][1].b!) out.push(`${xs[i - 1][0]}/${xs[i][0]}`);
  return out;
}

describe("reclaimAbandoned: one remover per abandoned generation", () => {
  it("a second contender that judged the same abandoned lock can't remove the fresh lock that replaced it", () => {
    const L = path.join(dir, "j.lock");
    fs.mkdirSync(L);
    fs.utimesSync(L, HOUR_AGO(), HOUR_AGO());
    const seen = fs.lstatSync(L); // both A and B look now, and both see it abandoned
    const abandoned = (st: fs.Stats) => Date.now() - st.mtimeMs > 10_000;

    expect(reclaimAbandoned(L, seen, abandoned, { keyStaleMs: 10_000 })).toBe("removed"); // A
    fs.mkdirSync(L); // A takes the fresh lock
    const fresh = fs.lstatSync(L).ino;

    expect(reclaimAbandoned(L, seen, abandoned, { keyStaleMs: 10_000 })).toBe("busy"); // B: A's key is fresh
    expect(fs.lstatSync(L).ino).toBe(fresh);

    clearReclaimKeys(L); // A, now holding, clears old keys; B tries again with its old look
    expect(reclaimAbandoned(L, seen, abandoned, { keyStaleMs: 10_000 })).toBe("changed");
    expect(fs.lstatSync(L).ino).toBe(fresh);
  });

  it("a reclaimer that died holding the key is taken over once its key is stale", () => {
    const L = path.join(dir, "j.lock");
    fs.mkdirSync(L);
    fs.utimesSync(L, HOUR_AGO(), HOUR_AGO());
    const seen = fs.lstatSync(L);
    const key = `${L}.reclaim-${lockGeneration(seen)}`;
    fs.writeFileSync(key, "", { mode: 0o600 }); // it created the key, then died
    expect(reclaimAbandoned(L, seen, () => true, { keyStaleMs: 10_000 })).toBe("busy"); // could still be working
    fs.utimesSync(key, HOUR_AGO(), HOUR_AGO());
    expect(reclaimAbandoned(L, seen, () => true, { keyStaleMs: 10_000 })).toBe("removed"); // taken over via <key>.1
    expect(fs.existsSync(`${key}.1`)).toBe(true);
    expect(fs.existsSync(L)).toBe(false);
  });
});

describe("acquireDirLock", () => {
  function holder(): string {
    const p = path.join(dir, "holder.js");
    fs.writeFileSync(
      p,
      `const fs=require('fs'); const { acquireDirLock } = require(${DIST});
       const [target, ev, id, hold] = process.argv.slice(2);
       acquireDirLock(target, { staleMs: 10000, waitMs: 20000, refreshMs: 2000 }).then(async (release) => {
         if (!release) process.exit(3);
         fs.appendFileSync(ev, JSON.stringify({ id, p: "in", t: Number(process.hrtime.bigint() / 1000n) }) + "\\n");
         await new Promise((r) => setTimeout(r, +hold));
         fs.appendFileSync(ev, JSON.stringify({ id, p: "out", t: Number(process.hrtime.bigint() / 1000n) }) + "\\n");
         await release();
       });`
    );
    return p;
  }

  it("six processes racing one abandoned lock never overlap (25 rounds)", async () => {
    const h = holder();
    const bad: string[] = [];
    for (let round = 0; round < 25; round++) {
      const target = path.join(dir, `j${round}`);
      fs.mkdirSync(dirLockPath(target));
      fs.utimesSync(dirLockPath(target), HOUR_AGO(), HOUR_AGO());
      const ev = path.join(dir, `ev${round}.log`);
      const codes = await Promise.all(["H", "C1", "C2", "C3", "C4", "C5"].map((id, i) => run(h, [target, ev, id, i === 0 ? "300" : "40"])));
      expect(codes.every((c) => c === 0)).toBe(true);
      expect(events(ev).filter((e) => e.p === "in")).toHaveLength(6);
      bad.push(...overlaps(events(ev)).map((o) => `round ${round}: ${o}`));
    }
    expect(bad).toEqual([]);
  }, 120_000);

  it("a holder that refreshes is never judged abandoned, however long it holds", async () => {
    const target = path.join(dir, "j");
    const release = (await acquireDirLock(target, { staleMs: 300, waitMs: 0, refreshMs: 50 }))!;
    await sleep(900);
    expect(await acquireDirLock(target, { staleMs: 300, waitMs: 0 })).toBeNull();
    await release();
    const again = await acquireDirLock(target, { staleMs: 300, waitMs: 0 });
    expect(again).not.toBeNull();
    await again!();
  });

  it("release never removes a lock that is no longer ours, and the holder is told", async () => {
    const target = path.join(dir, "j");
    let compromised = 0;
    const release = (await acquireDirLock(target, { staleMs: 10_000, waitMs: 0, refreshMs: 20, onCompromised: () => compromised++ }))!;
    fs.rmSync(dirLockPath(target), { recursive: true }); // a reclaimer removed it (on Linux the next mkdir
    fs.mkdirSync(dirLockPath(target)); // often gets the same inode back), and someone else holds it now
    const theirs = fs.lstatSync(dirLockPath(target)).ino;
    await sleep(80);
    expect(compromised).toBe(1);
    await release();
    expect(fs.lstatSync(dirLockPath(target)).ino).toBe(theirs);
  });

  it("reads a lock left by the previous library the same way: fresh is held, abandoned is taken", async () => {
    const target = path.join(dir, "j");
    fs.mkdirSync(dirLockPath(target));
    expect(isDirLockHeld(target, 10_000)).toBe(true);
    expect(await acquireDirLock(target, { staleMs: 10_000, waitMs: 0 })).toBeNull();
    fs.utimesSync(dirLockPath(target), HOUR_AGO(), HOUR_AGO());
    expect(isDirLockHeld(target, 10_000)).toBe(false);
    const release = await acquireDirLock(target, { staleMs: 10_000, waitMs: 0 });
    expect(release).not.toBeNull();
    await release!();
    expect(fs.readdirSync(dir)).toEqual([]); // lock and reclaim keys gone
  });
});

describe("daemon singleton", () => {
  function starter(): string {
    const p = path.join(dir, "starter.js");
    fs.writeFileSync(
      p,
      `const fs=require('fs'); const { acquireSingleton } = require(${DIST});
       const [root, ev, id] = process.argv.slice(2);
       let lock; try { lock = acquireSingleton(root, Date.now()); } catch { process.exit(0); }
       fs.appendFileSync(ev, JSON.stringify({ id, p: "in", t: Number(process.hrtime.bigint() / 1000n) }) + "\\n");
       setTimeout(() => { fs.appendFileSync(ev, JSON.stringify({ id, p: "out", t: Number(process.hrtime.bigint() / 1000n) }) + "\\n"); lock.release(); }, 400);`
    );
    return p;
  }
  const deadPid = () => {
    // a pid that isn't running: well above the usual pid range, checked
    for (let pid = 4_000_000; ; pid++) {
      try {
        process.kill(pid, 0);
      } catch (e: any) {
        if (e.code === "ESRCH") return pid;
      }
    }
  };

  it("starters racing a dead daemon's lock never run two daemons at once (20 rounds, owner-record and legacy locks)", async () => {
    const s = starter();
    const problems: string[] = [];
    for (let round = 0; round < 20; round++) {
      const root = path.join(dir, `r${round}`);
      fs.mkdirSync(root, { mode: 0o700 });
      const lock = path.join(root, "daemon.lock");
      const dead = { pid: deadPid(), token: "ab12", startedMs: 1 };
      if (round % 2 === 0) fs.writeFileSync(lock, JSON.stringify(dead), { mode: 0o600 }); // this version: owner in the lock
      else {
        fs.writeFileSync(lock, "", { mode: 0o600 }); // previous version: empty lock, owner in daemon.pid
        fs.writeFileSync(path.join(root, "daemon.pid"), JSON.stringify(dead), { mode: 0o600 });
      }
      fs.utimesSync(lock, HOUR_AGO(), HOUR_AGO());
      const ev = path.join(dir, `ev${round}.log`);
      await Promise.all(["S1", "S2", "S3", "S4", "S5", "S6"].map((id) => run(s, [root, ev, id])));
      if (!events(ev).some((e) => e.p === "in")) problems.push(`round ${round}: nobody reclaimed the dead daemon's lock`);
      problems.push(...overlaps(events(ev)).map((o) => `round ${round}: overlap ${o}`));
    }
    expect(problems).toEqual([]);
  }, 120_000);

  it("a just-created lock with no owner yet is left alone; an old one with a dead pidfile is reclaimed", () => {
    const lock = path.join(dir, "daemon.lock");
    fs.writeFileSync(lock, "", { mode: 0o600 });
    expect(() => acquireSingleton(dir, 0)).toThrow(/starting/);
    fs.utimesSync(lock, HOUR_AGO(), HOUR_AGO());
    const a = acquireSingleton(dir, 0);
    expect(JSON.parse(fs.readFileSync(lock, "utf8")).token).toBe(a.record.token);
    expect(() => acquireSingleton(dir, 1)).toThrow(SingletonLockError);
    a.release();
    expect(fs.existsSync(lock)).toBe(false);
  });
});
