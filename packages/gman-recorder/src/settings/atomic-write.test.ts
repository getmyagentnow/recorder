// Same-directory atomic write + owner/path-safety + durable-rollback proofs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import {
  safeWriteFileAtomic,
  ensureSafeDir,
  RecoveryRequiredError,
  CleanupRequiredError,
  __setGetuidForTest,
} from "./atomic-write.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-atomic-"));
try {
  check("writes a new file atomically at mode 0600, no stray temp/backup", () => {
    const t = path.join(tmp, "a.json");
    safeWriteFileAtomic(t, "hello");
    assert.strictEqual(fs.readFileSync(t, "utf8"), "hello");
    assert.strictEqual(fs.statSync(t).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => f.startsWith(".a.json")), []);
  });

  check("overwrites existing; no backup remains on success", () => {
    const t = path.join(tmp, "b.json");
    fs.writeFileSync(t, "old", { mode: 0o600 });
    safeWriteFileAtomic(t, "new");
    assert.strictEqual(fs.readFileSync(t, "utf8"), "new");
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => f.startsWith(".b.json")), []);
  });

  check("refuses a symlink target (link + its target untouched)", () => {
    const real = path.join(tmp, "real.txt");
    fs.writeFileSync(real, "secret-ish");
    const link = path.join(tmp, "link.json");
    fs.symlinkSync(real, link);
    assert.throws(() => safeWriteFileAtomic(link, "x"), /symlink|non-regular/);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.strictEqual(fs.readFileSync(real, "utf8"), "secret-ish");
  });

  check("refuses a group/world-writable parent directory", () => {
    const bad = path.join(tmp, "openparent");
    fs.mkdirSync(bad, { mode: 0o777 });
    fs.chmodSync(bad, 0o777);
    assert.throws(() => safeWriteFileAtomic(path.join(bad, "c.json"), "x"), /group\/world-writable/);
  });

  check("refuses a target/parent not owned by the current user (uid seam)", () => {
    const t = path.join(tmp, "owned.json");
    const realuid = process.getuid ? process.getuid() : 0;
    __setGetuidForTest(() => realuid + 1); // pretend everything is owned by someone else
    try {
      assert.throws(() => safeWriteFileAtomic(t, "x"), /not owned by the current user/);
    } finally {
      __setGetuidForTest(null);
    }
  });

  check("refuses an existing target with an unexpected mode (requireExistingMode)", () => {
    const t = path.join(tmp, "mode.json");
    fs.writeFileSync(t, "x", { mode: 0o644 });
    assert.throws(() => safeWriteFileAtomic(t, "y", { requireExistingMode: 0o600 }), /unexpected mode/);
  });

  check("ensureSafeDir creates nested dir 0700 under trustedRoot; refuses symlinked intermediate + escape", () => {
    const root = path.join(tmp, "troot");
    fs.mkdirSync(root, { mode: 0o700 });
    ensureSafeDir(path.join(root, "a", "b"), root, 0o700);
    assert.strictEqual(fs.statSync(path.join(root, "a", "b")).mode & 0o777, 0o700);
    // symlinked intermediate is refused (not followed)
    const realdir = path.join(tmp, "realdir");
    fs.mkdirSync(realdir);
    fs.symlinkSync(realdir, path.join(root, "lnk"));
    assert.throws(() => ensureSafeDir(path.join(root, "lnk", "x"), root), /symlinked path component/);
    // escaping the trusted root is refused
    assert.throws(() => ensureSafeDir(path.join(tmp, "outside"), root), /escapes trusted root/);
  });

  check("post-rename failure on existing target: restored from durable backup (atomic)", () => {
    const t = path.join(tmp, "d.json");
    fs.writeFileSync(t, "orig", { mode: 0o600 });
    assert.throws(
      () => safeWriteFileAtomic(t, "new", { __afterRename: () => { throw new Error("boom-after"); } }),
      /boom-after/
    );
    assert.strictEqual(fs.readFileSync(t, "utf8"), "orig", "restored to original");
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => f.startsWith(".d.json")), [], "no stray temp/backup");
  });

  check("post-rename failure on absent target: rolls back to absent", () => {
    const t = path.join(tmp, "e.json");
    assert.throws(
      () => safeWriteFileAtomic(t, "new", { __afterRename: () => { throw new Error("boom-absent"); } }),
      /boom-absent/
    );
    assert.strictEqual(fs.existsSync(t), false, "new file rolled back to absent");
  });

  check("restore failure → RecoveryRequiredError, backup retained with original", () => {
    const t = path.join(tmp, "f.json");
    const OLD = "SECRETVAL_OLD";
    fs.writeFileSync(t, OLD, { mode: 0o600 });
    let err: any;
    try {
      safeWriteFileAtomic(t, "SECRETVAL_NEW", { __afterRename: () => { throw new Error("boom"); }, __failRestore: true });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof RecoveryRequiredError, "typed recovery error");
    assert.ok(!err.message.includes("SECRETVAL"), "error message carries no secret/content");
    assert.ok(fs.existsSync(err.backup), "backup retained (never delete the last copy)");
    assert.strictEqual(fs.readFileSync(err.backup, "utf8"), OLD, "backup holds the original");
    fs.unlinkSync(err.backup);
  });

  check("refuses when the existing target is replaced (identity change) before rename", () => {
    const t = path.join(tmp, "id.json");
    fs.writeFileSync(t, "orig", { mode: 0o600 });
    // Either detector may fire depending on the filesystem: the dev/inode guard,
    // or the content-drift guard when the OS reuses the freed inode for the
    // recreated file (common on Linux). The invariant is the refusal itself.
    assert.throws(
      () => safeWriteFileAtomic(t, "new", { __beforeRename: () => { fs.unlinkSync(t); fs.writeFileSync(t, "concurrent", { mode: 0o600 }); } }),
      /identity changed|removed\/replaced|content changed in place/
    );
    assert.strictEqual(fs.readFileSync(t, "utf8"), "concurrent", "concurrent file must not be overwritten");
  });

  check("refuses when a file appears at an initially-absent target before rename", () => {
    const t = path.join(tmp, "appear.json");
    assert.throws(
      () => safeWriteFileAtomic(t, "new", { __beforeRename: () => { fs.writeFileSync(t, "raced", { mode: 0o600 }); } }),
      /appeared/
    );
    assert.strictEqual(fs.readFileSync(t, "utf8"), "raced", "raced file untouched");
  });

  check("partial/failed backup fsync: no untracked .bak/.tmp left, target unchanged", () => {
    const t = path.join(tmp, "pb.json");
    fs.writeFileSync(t, "orig", { mode: 0o600 });
    assert.throws(() => safeWriteFileAtomic(t, "new", { __failBackupFsync: true }), /backup fsync/);
    assert.strictEqual(fs.readFileSync(t, "utf8"), "orig");
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => f.startsWith(".pb.json")), [], "no stray .bak/.tmp");
  });

  check("committed write whose backup can't be removed → CleanupRequiredError (write still committed)", () => {
    const t = path.join(tmp, "cl.json");
    fs.writeFileSync(t, "orig", { mode: 0o600 });
    let err: any;
    try {
      safeWriteFileAtomic(t, "committed-new", { __failBackupCleanup: true });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof CleanupRequiredError, "typed cleanup-required error");
    assert.strictEqual(fs.readFileSync(t, "utf8"), "committed-new", "the write DID commit (no restore)");
    assert.ok(fs.existsSync(err.backup), "the un-removable backup is reported");
    fs.unlinkSync(err.backup);
  });

  check("ensureSafeDir refuses a group/world-writable intermediate directory", () => {
    const root = path.join(tmp, "wroot");
    fs.mkdirSync(root, { mode: 0o700 });
    const mid = path.join(root, "mid");
    fs.mkdirSync(mid, { mode: 0o777 });
    fs.chmodSync(mid, 0o777);
    assert.throws(() => ensureSafeDir(path.join(mid, "sub"), root), /group\/world-writable intermediate/);
  });

  check("temp write failure cleans the secret-bearing .tmp (no leak) and leaves target unchanged", () => {
    const t = path.join(tmp, "tw.json");
    fs.writeFileSync(t, "orig", { mode: 0o600 });
    assert.throws(() => safeWriteFileAtomic(t, "SECRETVAL", { __failTempWrite: true }), /injected temp write failure/);
    assert.strictEqual(fs.readFileSync(t, "utf8"), "orig", "target untouched");
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => f.startsWith(".tw.json")), [], "no stray .tmp/.bak");
  });

  check("temp write failure whose .tmp can't be removed → CleanupRequiredError names the retained scratch", () => {
    const t = path.join(tmp, "twc.json");
    fs.writeFileSync(t, "orig", { mode: 0o600 });
    let err: any;
    try {
      safeWriteFileAtomic(t, "SECRETVAL", { __failTempWrite: true, __failTempCleanup: true });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof CleanupRequiredError, "typed cleanup-required error for leaked temp");
    assert.ok(!err.message.includes("SECRETVAL"), "error carries no secret");
    assert.ok(fs.existsSync(err.backup) && path.basename(err.backup).startsWith(".twc.json"), "the retained .tmp is named");
    assert.strictEqual(fs.readFileSync(t, "utf8"), "orig", "target unchanged");
    fs.unlinkSync(err.backup);
  });

  check("partial-backup whose .bak can't be removed → CleanupRequiredError names the retained scratch", () => {
    const t = path.join(tmp, "pbc.json");
    fs.writeFileSync(t, "orig", { mode: 0o600 });
    let err: any;
    try {
      safeWriteFileAtomic(t, "SECRETVAL", { __failBackupFsync: true, __failBackupScratchCleanup: true });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof CleanupRequiredError, "typed cleanup-required error for leaked backup");
    assert.ok(fs.existsSync(err.backup) && path.basename(err.backup).startsWith(".pbc.json"), "the retained .bak is named");
    assert.strictEqual(fs.readFileSync(t, "utf8"), "orig", "target unchanged");
    fs.unlinkSync(err.backup);
  });

  check("refuses an in-place content change (same inode, bytes rewritten) before rename", () => {
    const t = path.join(tmp, "drift.json");
    fs.writeFileSync(t, "orig-content", { mode: 0o600 });
    const inoBefore = fs.statSync(t).ino;
    assert.throws(
      () => safeWriteFileAtomic(t, "new", { __beforeRename: () => { fs.writeFileSync(t, "edited-in-place", { mode: 0o600 }); } }),
      /content changed in place/
    );
    assert.strictEqual(fs.statSync(t).ino, inoBefore, "same inode (in-place edit, not a replacement)");
    assert.strictEqual(fs.readFileSync(t, "utf8"), "edited-in-place", "concurrent in-place edit preserved");
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => f.startsWith(".drift.json")), [], "no stray scratch");
  });

  console.log(`\natomic-write: ${passed}/19 passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
