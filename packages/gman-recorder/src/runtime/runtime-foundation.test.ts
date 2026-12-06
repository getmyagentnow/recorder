// Managed-runtime foundation proofs: GMAN_HOME layout,
// Node interpreter record/revalidate, single-writer lock, owner manifest.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { resolveGmanHome, layout, ensureLayout } from "./paths.ts";
import { resolveInterpreter, recordInterpreter, revalidateInterpreter, SUPPORTED_MAJORS, ManagedRuntimeError } from "./node-interpreter.ts";
import { withWriterLock, isLocked, LockHeldError } from "./lock.ts";
import { writeManifest, readManifest, withOwnedId, removalBoundary, purgeBoundary, fingerprint, ManifestError, __setGetuidForTest as __setManifestGetuid, type Manifest } from "./manifest.ts";

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

export const run = async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-runtime-"));
  // A GMAN_HOME's parent (the user's home dir) always exists in real use.
  const gmanRoot = (name: string) => {
    const parent = path.join(tmp, name);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    return path.join(parent, ".gman");
  };
  try {
    // ---- paths ----
    await check("resolveGmanHome: default is <home>/.gman; GMAN_HOME override must be absolute", () => {
      assert.ok(resolveGmanHome({} as any).endsWith(`${path.sep}.gman`));
      assert.strictEqual(resolveGmanHome({ GMAN_HOME: "/abs/gman" } as any), "/abs/gman");
      assert.throws(() => resolveGmanHome({ GMAN_HOME: "relative/x" } as any), /absolute/);
      assert.throws(() => resolveGmanHome({ GMAN_HOME: "~/x" } as any), /absolute/);
    });

    await check("ensureLayout creates a 0700 managed tree and refuses a loose root", () => {
      const root = gmanRoot("home");
      const L = ensureLayout(root);
      for (const d of [L.root, L.binDir, L.stagingDir, L.versionsDir, L.stateDir, L.journalDir, L.outboxDir, L.rawDir]) {
        assert.strictEqual(fs.statSync(d).mode & 0o777, 0o700, d);
      }
      assert.strictEqual(L.currentLink, path.join(L.binDir, "current"));
      assert.strictEqual(L.lockFile, path.join(L.root, ".writer-lock")); // OUTSIDE every removable boundary
      // a group/other-accessible existing root is refused
      const loose = path.join(tmp, "loose-gman");
      fs.mkdirSync(loose, { mode: 0o755 });
      fs.chmodSync(loose, 0o755);
      assert.throws(() => ensureLayout(loose), /group\/other-accessible/);
    });

    await check("layout is pure and rejects a non-absolute root", () => {
      assert.throws(() => layout("rel"), /absolute/);
      const L = layout("/x/.gman");
      assert.strictEqual(L.runtimePath, "/x/.gman/state/runtime.json");
      assert.strictEqual(L.manifestPath, "/x/.gman/state/manifest.json");
    });

    // ---- node interpreter ----
    const L = ensureLayout(gmanRoot("rt"));

    await check("resolveInterpreter accepts the running (supported) Node and records/revalidates it", () => {
      const rec = resolveInterpreter();
      assert.ok(SUPPORTED_MAJORS.includes(rec.node_major));
      recordInterpreter(L.runtimePath, rec);
      assert.strictEqual(fs.statSync(L.runtimePath).mode & 0o777, 0o600);
      const back = revalidateInterpreter(L.runtimePath);
      assert.strictEqual(back.node_path, rec.node_path);
      assert.strictEqual(back.node_version, rec.node_version);
    });

    await check("revalidate: missing/moved interpreter → typed ManagedRuntimeError (no settings touched)", () => {
      recordInterpreter(L.runtimePath, { node_path: path.join(tmp, "no", "such", "node"), node_version: "v22.0.0", node_major: 22 });
      const e = grab(() => revalidateInterpreter(L.runtimePath));
      assert.ok(e instanceof ManagedRuntimeError && e.code === "node_missing", `got ${e}`);
    });

    await check("revalidate: recorded version drift is refused", () => {
      const real = resolveInterpreter();
      recordInterpreter(L.runtimePath, { node_path: real.node_path, node_version: "v22.0.0-stale", node_major: 22 });
      const e = grab(() => revalidateInterpreter(L.runtimePath));
      assert.ok(e instanceof ManagedRuntimeError && e.code === "node_version_drift", `got ${e}`);
    });

    await check("revalidate: an unsupported interpreter version is refused", () => {
      // a tiny fake "node" that reports an unsupported major
      const fake = path.join(tmp, "fake-node");
      fs.writeFileSync(fake, "#!/bin/sh\necho v18.20.4\n", { mode: 0o755 });
      fs.chmodSync(fake, 0o755);
      recordInterpreter(L.runtimePath, { node_path: fake, node_version: "v18.20.4", node_major: 18 });
      const e = grab(() => revalidateInterpreter(L.runtimePath));
      assert.ok(e instanceof ManagedRuntimeError && e.code === "node_unsupported", `got ${e}`);
    });

    // ---- single-writer lock ----
    await check("withWriterLock serializes writers; a second writer fails cleanly", async () => {
      let ranInner = false;
      const result = await withWriterLock(L.lockFile, async () => {
        assert.strictEqual(await isLocked(L.lockFile), true, "held while inside");
        await assert.rejects(withWriterLock(L.lockFile, async () => { ranInner = true; }, { retries: 0 }), LockHeldError);
        return 42;
      });
      assert.strictEqual(result, 42);
      assert.strictEqual(ranInner, false, "second writer never entered the critical section");
      assert.strictEqual(await isLocked(L.lockFile), false, "released after");
    });

    // ---- owner manifest ----
    await check("manifest round-trips (ownership IDs) and stores fingerprints only", () => {
      const SECRET = "x-gman-local-secret=SUPERSECRET_VAL";
      const m: Manifest = {
        manifest_version: 1,
        recorder_version: "0.1.0",
        owned: ["bin", "state"],
        settings: {
          settings_path: "/repo/.claude/settings.local.json",
          header_fingerprint: fingerprint(SECRET),
          hook_command_fingerprint: fingerprint(`${L.currentLink}/bin/gman hook`),
        },
      };
      writeManifest(L.manifestPath, m);
      assert.strictEqual(fs.statSync(L.manifestPath).mode & 0o777, 0o600);
      const raw = fs.readFileSync(L.manifestPath, "utf8");
      assert.ok(!raw.includes("SUPERSECRET_VAL"), "no plaintext secret in manifest");
      assert.deepStrictEqual(readManifest(L.manifestPath), m);
    });

    await check("manifest: owned recording is idempotent; removal boundary maps IDs to managed locations", () => {
      let m = readManifest(L.manifestPath)!;
      const before = m.owned.length;
      m = withOwnedId(m, "bin"); // already present
      assert.strictEqual(m.owned.length, before);
      m = withOwnedId(m, "consent");
      assert.strictEqual(m.owned.length, before + 1);
      assert.deepStrictEqual(removalBoundary(m, L), [L.binDir, L.stateDir, L.consentPath]);
    });

    await check("manifest: captured-evidence IDs are not removable via ordinary uninstall", () => {
      for (const ev of ["raw", "journal", "outbox"]) {
        assert.throws(() => writeManifest(L.manifestPath, { manifest_version: 1, recorder_version: "0.1.0", owned: [ev] } as any), ManifestError, `write rejects owned:[${ev}]`);
        // a hand-tampered manifest naming evidence is refused on read too
        fs.writeFileSync(L.manifestPath, JSON.stringify({ manifest_version: 1, recorder_version: "0.1.0", owned: [ev] }));
        fs.chmodSync(L.manifestPath, 0o600);
        assert.throws(() => readManifest(L.manifestPath), ManifestError, `read rejects owned:[${ev}]`);
      }
      // restore a valid manifest for later checks
      writeManifest(L.manifestPath, { manifest_version: 1, recorder_version: "0.1.0", owned: ["bin", "state"] });
    });

    await check("manifest: --purge is a separate boundary covering only evidence, never touched by uninstall", () => {
      const m = readManifest(L.manifestPath)!;
      // Identity + seq join the purge boundary (and only the purge boundary).
      assert.deepStrictEqual(purgeBoundary(L), [L.journalDir, L.queueDir, L.outboxDir, L.rawDir, L.installationIdPath, L.installationSeqPath]);
      const removable = removalBoundary(m, L);
      for (const ev of [L.journalDir, L.queueDir, L.outboxDir, L.rawDir]) {
        assert.ok(!removable.includes(ev), "evidence dir absent from the uninstall removal set");
      }
    });

    await check("manifest: a symlinked owned location (or intermediate) is refused via the no-follow walk", () => {
      const r2 = gmanRoot("mlink");
      fs.mkdirSync(r2, { mode: 0o700 });
      const L2 = layout(r2);
      fs.symlinkSync("/tmp", L2.binDir); // the mapped `bin` location is itself a symlink
      const tampered = { manifest_version: 1, recorder_version: "0.1.0", owned: ["bin"] } as Manifest;
      assert.throws(() => removalBoundary(tampered, L2), /symlink/);
    });

    await check("manifest: final type/owner/mode of removal + purge targets is validated", () => {
      const ownedBin = { manifest_version: 1, recorder_version: "0.1.0", owned: ["bin"] } as Manifest;
      // unsafe (0777) directory → refused for ordinary removal and purge
      fs.chmodSync(L.binDir, 0o777);
      assert.throws(() => removalBoundary(ownedBin, L), /unsafe mode/);
      fs.chmodSync(L.binDir, 0o700);
      fs.chmodSync(L.rawDir, 0o777);
      assert.throws(() => purgeBoundary(L), /unsafe mode/);
      fs.chmodSync(L.rawDir, 0o700);
      // wrong type: a credentials location that is a directory (want a regular file)
      fs.mkdirSync(L.credentialsPath, { mode: 0o700 });
      const ownedCred = { manifest_version: 1, recorder_version: "0.1.0", owned: ["credentials"] } as Manifest;
      assert.throws(() => removalBoundary(ownedCred, L), /not a regular file/);
      fs.rmdirSync(L.credentialsPath);
      // wrong owner (uid seam)
      const realuid = process.getuid ? process.getuid() : 0;
      __setManifestGetuid(() => realuid + 1);
      try {
        assert.throws(() => removalBoundary({ manifest_version: 1, recorder_version: "0.1.0", owned: ["state"] } as Manifest, L), /not owned by the current user/);
      } finally {
        __setManifestGetuid(null);
      }
    });

    await check("manifest: schema-invalid, unsafe-mode, and symlinked files are rejected", () => {
      fs.writeFileSync(L.manifestPath, JSON.stringify({ manifest_version: 2, recorder_version: "0.1.0", owned: [] }), { mode: 0o600 });
      assert.throws(() => readManifest(L.manifestPath), ManifestError);
      const good = { manifest_version: 1, recorder_version: "0.1.0", owned: [] };
      fs.writeFileSync(L.manifestPath, JSON.stringify(good));
      fs.chmodSync(L.manifestPath, 0o644); // writeFileSync's mode is ignored for an existing file
      assert.throws(() => readManifest(L.manifestPath), /unsafe/);
      // a symlinked manifest is refused (no-follow open)
      fs.unlinkSync(L.manifestPath);
      fs.symlinkSync("/etc/hosts", L.manifestPath);
      assert.throws(() => readManifest(L.manifestPath), /symlinked manifest/);
      fs.unlinkSync(L.manifestPath);
    });

    await check("lock: an unsafe sentinel (symlink or wrong mode) is refused", async () => {
      const bad = ensureLayout(gmanRoot("lockbad"));
      fs.symlinkSync("/etc/hosts", bad.lockFile);
      await assert.rejects(withWriterLock(bad.lockFile, async () => {}), /symlinked lock sentinel/);
      fs.unlinkSync(bad.lockFile);
      fs.writeFileSync(bad.lockFile, "");
      fs.chmodSync(bad.lockFile, 0o644);
      await assert.rejects(withWriterLock(bad.lockFile, async () => {}), /unsafe mode/);
    });

    console.log(`\nruntime-foundation: ${passed} checks passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
};

function grab(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected the call to throw");
}
