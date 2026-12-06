// Managed-runtime atomic-promotion proofs:
// checksum gate, non-mutating self-test, atomic promote + pointer swap,
// idempotent reuse, integrity conflict, and the pointer-switch commit boundary.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { ensureLayout } from "../runtime/paths.ts";
import {
  promote,
  computeDirChecksum,
  currentTarget,
  currentLauncher,
  swapCurrent,
  IntegrityError,
  IntegrityConflictError,
  SelfTestError,
  DurabilityError,
  __setFsyncDirForTest,
} from "./promote.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-promote-"));
let seq = 0;
function stage(stagingDir: string, files: Record<string, string>): string {
  const dir = path.join(stagingDir, `stage.${seq++}`);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const launcher = path.join(dir, "bin", "gman");
  if (fs.existsSync(launcher)) fs.chmodSync(launcher, 0o755); // a real launcher is executable
  return dir;
}
const BUILD_A = { "bin/gman": "#!/usr/bin/env node\nconsole.log('a')\n", "package.json": '{"name":"@gman-ai/recorder"}\n' };
const BUILD_B = { "bin/gman": "#!/usr/bin/env node\nconsole.log('b')\n", "package.json": '{"name":"@gman-ai/recorder"}\n' };

try {
  const L = (() => {
    const parent = path.join(tmp, "h");
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    return ensureLayout(path.join(parent, ".gman"));
  })();

  check("promotes a verified build and commits it via the current pointer", () => {
    const s = stage(L.stagingDir, BUILD_A);
    const sum = computeDirChecksum(s);
    const r = promote({ layout: L, version: "1.0.0", stagedDir: s, expectedChecksum: sum });
    assert.strictEqual(r.promoted, true);
    assert.strictEqual(r.reused, false);
    assert.ok(fs.existsSync(path.join(L.versionsDir, "1.0.0", "bin", "gman")), "version promoted");
    assert.ok(!fs.existsSync(s), "staging consumed by the atomic rename");
    assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"), "pointer committed to the new version");
    assert.strictEqual(currentLauncher(L), path.join(L.versionsDir, "1.0.0", "bin", "gman"), "launcher resolves + validates the real executable");
    assert.ok(fs.lstatSync(L.currentLink).isSymbolicLink(), "current is a symlink");
    assert.strictEqual(fs.readlinkSync(L.currentLink), path.join("versions", "1.0.0"), "relative link keeps the tree relocatable");
  });

  check("checksum mismatch is refused before versions/ is touched", () => {
    const s = stage(L.stagingDir, BUILD_B);
    assert.throws(
      () => promote({ layout: L, version: "9.9.9", stagedDir: s, expectedChecksum: "sha256:" + "0".repeat(64) }),
      IntegrityError
    );
    assert.ok(!fs.existsSync(path.join(L.versionsDir, "9.9.9")), "no version dir created on mismatch");
    assert.ok(fs.existsSync(s), "staging left intact for inspection");
  });

  check("same version + same digest → idempotent reuse (no re-stage, pointer reconciled)", () => {
    const s = stage(L.stagingDir, BUILD_A);
    const sum = computeDirChecksum(s);
    const r = promote({ layout: L, version: "1.0.0", stagedDir: s, expectedChecksum: sum });
    assert.strictEqual(r.reused, true);
    assert.strictEqual(r.promoted, false);
    assert.ok(fs.existsSync(s), "staging not consumed on reuse");
    assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"));
  });

  check("same version + different digest → integrity conflict, existing version untouched", () => {
    const s = stage(L.stagingDir, BUILD_B);
    const sum = computeDirChecksum(s);
    let err: any;
    try {
      promote({ layout: L, version: "1.0.0", stagedDir: s, expectedChecksum: sum });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof IntegrityConflictError, "typed conflict");
    // the already-installed 1.0.0 (BUILD_A) is preserved byte-for-byte
    assert.strictEqual(fs.readFileSync(path.join(L.versionsDir, "1.0.0", "bin", "gman"), "utf8"), BUILD_A["bin/gman"]);
  });

  check("a failing non-mutating self-test aborts before the pointer moves", () => {
    const s = stage(L.stagingDir, BUILD_B);
    const sum = computeDirChecksum(s);
    assert.throws(
      () => promote({ layout: L, version: "2.0.0", stagedDir: s, expectedChecksum: sum, selfTest: () => { throw new Error("boom"); } }),
      SelfTestError
    );
    assert.ok(!fs.existsSync(path.join(L.versionsDir, "2.0.0")), "no version promoted on self-test failure");
    assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"), "pointer still on the prior version");
  });

  check("upgrade round trip: promote v2 then swap back to v1 atomically", () => {
    const s = stage(L.stagingDir, BUILD_B);
    const sum = computeDirChecksum(s);
    promote({ layout: L, version: "2.0.0", stagedDir: s, expectedChecksum: sum });
    assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "2.0.0"), "upgraded");
    swapCurrent(L, path.join(L.versionsDir, "1.0.0")); // pointer-only rollback
    assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "1.0.0"), "rolled back to v1");
    assert.ok(fs.existsSync(path.join(L.versionsDir, "2.0.0")), "v2 retained for re-activation");
  });

  check("a symlink hidden inside a staged artifact is rejected by the checksum", () => {
    const s = stage(L.stagingDir, BUILD_A);
    fs.symlinkSync("/etc/passwd", path.join(s, "sneaky"));
    assert.throws(() => computeDirChecksum(s), /symlink inside a staged artifact/);
  });

  check("a self-test that mutates the artifact invalidates the digest and is refused", () => {
    const s = stage(L.stagingDir, BUILD_A);
    const sum = computeDirChecksum(s);
    assert.throws(
      () => promote({ layout: L, version: "3.0.0", stagedDir: s, expectedChecksum: sum, selfTest: (d) => { fs.writeFileSync(path.join(d, "bin", "gman"), "tampered-by-selftest"); } }),
      IntegrityError
    );
    assert.ok(!fs.existsSync(path.join(L.versionsDir, "3.0.0")), "not promoted after post-self-test digest change");
  });

  check("external and symlinked staging/version directories are refused", () => {
    // staging outside the managed tree
    const outside = path.join(tmp, "outside-stage");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "x"), "y");
    assert.throws(() => promote({ layout: L, version: "4.0.0", stagedDir: outside, expectedChecksum: "sha256:" + "0".repeat(64) }), /is outside/);
    // a symlinked staging dir is refused before any checksum
    const real = path.join(tmp, "real-stage");
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, "x"), "y");
    const linkStage = path.join(L.stagingDir, "linky");
    fs.symlinkSync(real, linkStage);
    assert.throws(() => promote({ layout: L, version: "4.0.0", stagedDir: linkStage, expectedChecksum: "sha256:" + "0".repeat(64) }), /symlinked path component|is a symlink/);
    // a symlinked versions/<ver> is never accepted as idempotent reuse
    fs.symlinkSync(path.join(L.versionsDir, "1.0.0"), path.join(L.versionsDir, "5.0.0"));
    const s = stage(L.stagingDir, BUILD_A);
    assert.throws(() => promote({ layout: L, version: "5.0.0", stagedDir: s, expectedChecksum: computeDirChecksum(s) }), IntegrityConflictError);
  });

  check("a commit-critical directory fsync failure surfaces as DurabilityError (not swallowed)", () => {
    const s = stage(L.stagingDir, BUILD_A);
    const sum = computeDirChecksum(s);
    __setFsyncDirForTest((_dir, op) => { if (op === "swapCurrent:bin") throw new Error("injected fsync failure"); });
    try {
      assert.throws(() => promote({ layout: L, version: "6.0.0", stagedDir: s, expectedChecksum: sum }), DurabilityError);
    } finally {
      __setFsyncDirForTest(null);
    }
    // the rename + pointer swap already happened; state is applied, just flagged for reconcile.
    assert.ok(fs.existsSync(path.join(L.versionsDir, "6.0.0")), "version is on disk");
    assert.strictEqual(currentTarget(L), path.join(L.versionsDir, "6.0.0"), "pointer applied; idempotent re-run reconciles");
  });

  check("a symlinked intermediate staging component cannot bridge an external dir into versions/", () => {
    const external = path.join(tmp, "external-build");
    fs.mkdirSync(path.join(external, "candidate", "bin"), { recursive: true });
    fs.writeFileSync(path.join(external, "candidate", "bin", "gman"), "external");
    const bridge = path.join(L.stagingDir, "bridge");
    fs.symlinkSync(external, bridge); // staging/bridge → outside GMAN_HOME
    const staged = path.join(bridge, "candidate"); // textually under staging/
    assert.throws(() => promote({ layout: L, version: "7.0.0", stagedDir: staged, expectedChecksum: "sha256:" + "0".repeat(64) }), /symlinked path component/);
    assert.ok(!fs.existsSync(path.join(L.versionsDir, "7.0.0")), "external directory not moved into versions/");
  });

  check("current pointing at a symlinked versions/<ver> is refused by both currentTarget and currentLauncher", () => {
    const external = path.join(tmp, "ext-version");
    fs.mkdirSync(path.join(external, "bin"), { recursive: true });
    fs.writeFileSync(path.join(external, "bin", "gman"), "x", { mode: 0o755 });
    const evil = path.join(L.versionsDir, "evil");
    if (fs.existsSync(evil)) fs.unlinkSync(evil);
    fs.symlinkSync(external, evil); // versions/evil → outside GMAN_HOME
    if (fs.existsSync(L.currentLink)) fs.unlinkSync(L.currentLink);
    fs.symlinkSync(path.join("versions", "evil"), L.currentLink); // textually contained
    assert.throws(() => currentTarget(L), /symlinked path component/);
    assert.throws(() => currentLauncher(L), /symlinked path component/); // launcher does not follow it either
    fs.unlinkSync(L.currentLink);
    fs.unlinkSync(evil);
  });

  check("a nested/noncanonical versions/<ver>/subdir pointer is refused", () => {
    fs.mkdirSync(path.join(L.versionsDir, "1.0.0", "subdir"), { recursive: true });
    if (fs.existsSync(L.currentLink)) fs.unlinkSync(L.currentLink);
    fs.symlinkSync(path.join("versions", "1.0.0", "subdir"), L.currentLink);
    assert.throws(() => currentTarget(L), /directly at a versions\/<version>/);
    assert.throws(() => currentLauncher(L), /directly at a versions\/<version>/);
    fs.unlinkSync(L.currentLink);
    fs.rmdirSync(path.join(L.versionsDir, "1.0.0", "subdir"));
  });

  check("a missing / symlinked / non-executable launcher is refused", () => {
    // point current back at a good version, then tamper with its launcher
    if (fs.existsSync(L.currentLink)) fs.unlinkSync(L.currentLink);
    swapCurrent(L, path.join(L.versionsDir, "1.0.0"));
    const launcher = path.join(L.versionsDir, "1.0.0", "bin", "gman");
    // non-executable
    fs.chmodSync(launcher, 0o644);
    assert.throws(() => currentLauncher(L), /not executable/);
    fs.chmodSync(launcher, 0o755);
    // symlinked launcher
    fs.unlinkSync(launcher);
    fs.symlinkSync("/bin/sh", launcher);
    assert.throws(() => currentLauncher(L), /symlinked path component|is a symlink/);
    fs.unlinkSync(launcher);
    // missing launcher
    assert.throws(() => currentLauncher(L), /missing/);
    fs.writeFileSync(launcher, "restore", { mode: 0o755 }); // restore for later checks
  });

  check("an escaping or non-symlink current pointer is refused", () => {
    // current escaping managed versions
    if (fs.existsSync(L.currentLink)) fs.unlinkSync(L.currentLink);
    fs.symlinkSync(path.relative(L.binDir, tmp), L.currentLink); // → tmp (outside versions/)
    assert.throws(() => currentTarget(L), /escapes managed versions/);
    fs.unlinkSync(L.currentLink);
    // a non-symlink current is never clobbered
    fs.mkdirSync(L.currentLink);
    assert.throws(() => currentTarget(L), /not a symlink/);
    assert.throws(() => swapCurrent(L, path.join(L.versionsDir, "1.0.0")), /not a symlink/);
    fs.rmdirSync(L.currentLink);
  });

  console.log(`\npromote: ${passed} checks passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
