// Rotation state-machine + evidence + crash-recovery proofs.
// Adapters are file-backed fixtures so "reopen after crash" reads real state.
// The traffic proof is bound to the attempt via a monotonic watermark.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { RotationOrchestrator, RotationRecoveryError, fp, type ReceiverAdapter, type SettingsAdapter } from "./rotation.ts";

const PREFIX = "x-gman-local-secret=";

class ReceiverFixture implements ReceiverAdapter {
  constructor(private file: string) {}
  private load() {
    return fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : { slots: [], traffic: [], seq: 0 };
  }
  private save(s: any) {
    fs.writeFileSync(this.file, JSON.stringify(s), { mode: 0o600 });
  }
  seed(secret: string) {
    this.save({ slots: [{ fp: fp(secret), secret }], traffic: [], seq: 0 });
  }
  activeSlotFingerprints() {
    return this.load().slots.map((x: any) => x.fp);
  }
  secretForFingerprint(f: string) {
    return this.load().slots.find((x: any) => x.fp === f)?.secret ?? null;
  }
  addSlot(secret: string) {
    const s = this.load();
    if (!s.slots.some((x: any) => x.fp === fp(secret))) s.slots.push({ fp: fp(secret), secret });
    this.save(s);
  }
  setSlots(secrets: string[]) {
    const s = this.load();
    s.slots = secrets.map((secret) => ({ fp: fp(secret), secret }));
    this.save(s);
  }
  trafficWatermark() {
    return this.load().seq ?? 0;
  }
  trafficProvenForFingerprint(f: string, since: number) {
    return this.load().traffic.some((t: any) => t.fp === f && t.seq > since);
  }
  recordTraffic(secret: string) {
    const s = this.load();
    s.seq = (s.seq ?? 0) + 1;
    s.traffic.push({ fp: fp(secret), seq: s.seq });
    this.save(s);
  }
}
class SettingsFixture implements SettingsAdapter {
  constructor(private file: string) {}
  writeHeader(secret: string) {
    let doc: any = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : {};
    doc.env = doc.env || {};
    doc.env.OTEL_EXPORTER_OTLP_HEADERS = PREFIX + secret;
    fs.writeFileSync(this.file, JSON.stringify(doc), { mode: 0o600 });
  }
  readHeaderFingerprint() {
    if (!fs.existsSync(this.file)) return null;
    const hv = JSON.parse(fs.readFileSync(this.file, "utf8"))?.env?.OTEL_EXPORTER_OTLP_HEADERS;
    return typeof hv === "string" && hv.startsWith(PREFIX) ? fp(hv.slice(PREFIX.length)) : null;
  }
}

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-rot2-"));
let k = 0;
function scene() {
  const dir = path.join(tmp, `s${k++}`);
  // journal lives one level down (dir/state/journal.json) so containment has a
  // real intermediate component to defend — mirroring <GMAN_HOME>/state.
  fs.mkdirSync(path.join(dir, "state"), { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const rf = path.join(dir, "receiver.json");
  const sf = path.join(dir, "settings.json");
  const jf = path.join(dir, "state", "journal.json");
  const receiver = new ReceiverFixture(rf);
  const settings = new SettingsFixture(sf);
  receiver.seed("OLD");
  settings.writeHeader("OLD");
  const orch = () => new RotationOrchestrator(jf, new ReceiverFixture(rf), new SettingsFixture(sf), { trustedRoot: dir });
  return { dir, rf, sf, jf, receiver, settings, orch };
}
const active = (rf: string) => new ReceiverFixture(rf).activeSlotFingerprints();
const headerFp = (sf: string) => new SettingsFixture(sf).readHeaderFingerprint();

try {
  check("full rotation drives real receiver/settings side effects", () => {
    const s = scene();
    const o = s.orch();
    o.begin("NEW");
    assert.deepStrictEqual(active(s.rf).sort(), [fp("NEW"), fp("OLD")].sort());
    o.claudeUpdated();
    assert.strictEqual(headerFp(s.sf), fp("NEW"));
    s.receiver.recordTraffic("NEW"); // observed new-slot-authenticated traffic
    o.newProven();
    o.oldRevoked();
    assert.deepStrictEqual(active(s.rf), [fp("NEW")]);
    o.finalize();
    assert.strictEqual(o.phase(), "idle");
    assert.ok(!fs.existsSync(s.jf));
  });

  check("enforces transitions: reject reorder, skip, and repeat", () => {
    const s = scene();
    assert.throws(() => s.orch().claudeUpdated(), /invalid rotation transition/); // no begin
    const o = s.orch();
    o.begin("NEW");
    assert.throws(() => s.orch().newProven(), /invalid rotation transition/); // reorder
    assert.throws(() => s.orch().finalize(), /invalid rotation transition/); // skip
    assert.throws(() => s.orch().begin("X"), /already in progress/); // repeat
  });

  check("evidence: newProven requires new-slot-authenticated traffic (not generic)", () => {
    const s = scene();
    const o = s.orch();
    o.begin("NEW");
    o.claudeUpdated();
    s.receiver.recordTraffic("OLD"); // generic/old traffic must NOT count
    assert.throws(() => s.orch().newProven(), /no traffic authenticated by the new slot/);
    s.receiver.recordTraffic("NEW");
    s.orch().newProven(); // now passes
    assert.strictEqual(s.orch().phase(), "new_proven");
  });

  check("evidence: traffic proof is bound to this attempt (stale reused-fingerprint traffic rejected)", () => {
    const s = scene();
    s.receiver.recordTraffic("NEW"); // historical traffic for NEW's fingerprint, BEFORE this attempt
    const o = s.orch();
    o.begin("NEW"); // watermark captured after the historical record
    o.claudeUpdated();
    assert.throws(() => s.orch().newProven(), /no traffic authenticated by the new slot/); // pre-attempt traffic ignored
    s.receiver.recordTraffic("NEW"); // fresh, in-attempt traffic
    s.orch().newProven();
    assert.strictEqual(s.orch().phase(), "new_proven");
  });

  check("evidence: claudeUpdated fails if the header did not actually switch", () => {
    const s = scene();
    const jf = s.jf;
    const noop: SettingsAdapter = { writeHeader() {}, readHeaderFingerprint: () => fp("OLD") };
    const o = new RotationOrchestrator(jf, new ReceiverFixture(s.rf), noop, { trustedRoot: s.dir });
    o.begin("NEW");
    assert.throws(() => o.claudeUpdated(), /header did not switch/);
  });

  check("finalize refuses while the header does not match the sole accepted slot", () => {
    const s = scene();
    const o = s.orch();
    o.begin("NEW");
    o.claudeUpdated();
    s.receiver.recordTraffic("NEW");
    o.newProven();
    o.oldRevoked(); // receiver now only new; header new
    // simulate the header reverting to old before finalize
    s.settings.writeHeader("OLD");
    assert.throws(() => s.orch().finalize(), /do not both equal the new secret/);
  });

  check("crucial: side effect succeeded, phase write did not → recover finalizes from actual state", () => {
    const s = scene();
    const o = s.orch();
    o.begin("NEW");
    o.claudeUpdated();
    s.receiver.recordTraffic("NEW");
    o.newProven();
    // perform oldRevoked's side effect but do not advance the journal (crash after effect)
    s.receiver.setSlots(["NEW"]); // receiver now only NEW; header already NEW; journal still new_proven
    assert.strictEqual(s.orch().phase(), "new_proven");
    const outcome = s.orch().recover();
    assert.strictEqual(outcome, "converged");
    assert.deepStrictEqual(active(s.rf), [fp("NEW")], "converged on new");
    assert.strictEqual(headerFp(s.sf), fp("NEW"), "header matches sole slot");
    // New contract: durable convergence retains authority at old_revoked; only
    // the caller's live verification (or the absence of a live daemon) finalizes.
    assert.strictEqual(s.orch().phase(), "old_revoked", "authority retained until live verification");
    s.orch().finalize();
    assert.ok(!fs.existsSync(s.jf), "journal cleared only by finalize()");
  });

  check("reproduced outage: sole new slot + old header + journal → recover fixes the header, not just the journal", () => {
    const s = scene();
    const o = s.orch();
    o.begin("NEW");
    o.claudeUpdated();
    s.receiver.recordTraffic("NEW");
    o.newProven();
    // outage: receiver narrowed to new, but the header reverted/lost → stuck on old
    s.receiver.setSlots(["NEW"]);
    s.settings.writeHeader("OLD"); // header now unauthenticated against the receiver
    assert.strictEqual(headerFp(s.sf), fp("OLD"));
    const outcome = s.orch().recover();
    assert.strictEqual(outcome, "converged");
    assert.strictEqual(headerFp(s.sf), fp("NEW"), "recovery restored the header to the sole accepted slot");
    assert.deepStrictEqual(active(s.rf), [fp("NEW")]);
    assert.strictEqual(s.orch().phase(), "old_revoked", "authority retained until live verification");
    s.orch().finalize();
    assert.ok(!fs.existsSync(s.jf), "journal cleared only after header agreed AND finalize ran");
  });

  check("two-slot recover rolls the header forward onto new and awaits proof (safe steady state)", () => {
    const s = scene();
    const o = s.orch();
    o.begin("NEW");
    o.claudeUpdated();
    // crash before any proof: both slots, header on new, journal both_accepted-era
    // revert the journal to both_accepted and the header to old to force a forward+header-fix.
    s.settings.writeHeader("OLD");
    fs.writeFileSync(s.jf, JSON.stringify({ phase: "both_accepted", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW"), proof_since: 0 }), { mode: 0o600 });
    const outcome = s.orch().recover();
    assert.strictEqual(outcome, "converged");
    assert.strictEqual(headerFp(s.sf), fp("NEW"), "header moved onto new");
    assert.deepStrictEqual(active(s.rf).sort(), [fp("NEW"), fp("OLD")].sort(), "both still accepted, awaiting proof");
    assert.strictEqual(s.orch().phase(), "claude_updated", "journal retained at safe steady state");
  });

  check("retains journal on unrecoverable split: no accepted slot matches the rotation", () => {
    const s = scene();
    // journal claims a rotation, but the receiver accepts an unrelated slot only.
    fs.writeFileSync(s.jf, JSON.stringify({ phase: "new_proven", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW"), proof_since: 0 }), { mode: 0o600 });
    s.receiver.setSlots(["UNRELATED"]);
    assert.throws(() => s.orch().recover(), RotationRecoveryError);
    assert.ok(fs.existsSync(s.jf), "journal retained for manual review");
  });

  check("retains journal on unrecoverable split: no accepted receiver slot at all", () => {
    const s = scene();
    fs.writeFileSync(s.jf, JSON.stringify({ phase: "new_proven", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW"), proof_since: 0 }), { mode: 0o600 });
    s.receiver.setSlots([]);
    assert.throws(() => s.orch().recover(), RotationRecoveryError);
    assert.ok(fs.existsSync(s.jf), "journal retained");
  });

  check("begin-crash: receiver has both slots, no journal → recover rolls back to current", () => {
    const s = scene();
    s.receiver.addSlot("NEW"); // begin's addSlot happened; journal write lost
    assert.deepStrictEqual(active(s.rf).sort(), [fp("NEW"), fp("OLD")].sort());
    const outcome = s.orch().recover();
    assert.strictEqual(outcome, "converged");
    assert.deepStrictEqual(active(s.rf), [fp("OLD")], "rolled back to the header's current secret");
  });

  check("lost-new-secret: journal says rotating but new slot gone → recover rolls back to old", () => {
    const s = scene();
    // fabricate a journal claiming rotation, but the receiver only has old
    fs.writeFileSync(s.jf, JSON.stringify({ phase: "both_accepted", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW"), proof_since: 0 }), { mode: 0o600 });
    const outcome = s.orch().recover();
    assert.strictEqual(outcome, "converged");
    assert.deepStrictEqual(active(s.rf), [fp("OLD")]);
    assert.strictEqual(headerFp(s.sf), fp("OLD"), "header agrees with the sole accepted slot");
    // Rollback direction also retains authority (new_fp := the surviving slot)
    // until the caller's live verification finalizes it.
    assert.strictEqual(s.orch().phase(), "old_revoked", "authority retained until live verification");
    s.orch().finalize();
    assert.ok(!fs.existsSync(s.jf));
  });

  check("finalize with an un-removable journal → RotationRecoveryError (journal retained)", () => {
    const s = scene();
    const o = s.orch();
    o.begin("NEW");
    o.claudeUpdated();
    s.receiver.recordTraffic("NEW");
    o.newProven();
    o.oldRevoked();
    const failing = new RotationOrchestrator(s.jf, new ReceiverFixture(s.rf), new SettingsFixture(s.sf), { trustedRoot: s.dir, __failClear: true });
    assert.throws(() => failing.finalize(), RotationRecoveryError);
    assert.ok(fs.existsSync(s.jf), "journal retained when it cannot be verifiably removed");
  });

  check("begin refuses an inconsistent baseline (header != the sole active slot)", () => {
    const s = scene();
    s.settings.writeHeader("DIFFERENT"); // header no longer equals the OLD slot
    assert.throws(() => s.orch().begin("NEW"), /inconsistent baseline/);
    assert.ok(!fs.existsSync(s.jf), "no rotation started from a bad baseline");
  });

  check("oldRevoked refuses when the receiver slot set drifted from {old,new}", () => {
    const s = scene();
    const o = s.orch();
    o.begin("NEW");
    o.claudeUpdated();
    s.receiver.recordTraffic("NEW");
    o.newProven();
    s.receiver.setSlots(["UNRELATED", "NEW"]); // old replaced by an unrelated slot
    assert.throws(() => s.orch().oldRevoked(), /drifted from \{old,new\}/);
  });

  check("journal carries fingerprints only — never plaintext secrets", () => {
    const s = scene();
    s.orch().begin("NEW");
    const j = fs.readFileSync(s.jf, "utf8");
    assert.ok(!j.includes("NEW") && !j.includes("OLD"), "no secret in journal");
    assert.ok(j.includes("old_fp") && j.includes("new_fp"));
  });

  check("an unsafe journal is never state-machine authority (symlink/mode/owner/malformed)", () => {
    const untouched = (s: ReturnType<typeof scene>, before: { slots: string[]; header: string | null }) => {
      assert.deepStrictEqual(active(s.rf).sort(), before.slots, "slots untouched");
      assert.strictEqual(headerFp(s.sf), before.header, "settings untouched");
      assert.ok(fs.existsSync(s.jf) || fs.lstatSync(s.jf), "journal retained for review");
    };
    // symlinked journal
    let s = scene();
    let before = { slots: active(s.rf).sort(), header: headerFp(s.sf) };
    const ext = path.join(s.dir, "ext.json");
    fs.writeFileSync(ext, JSON.stringify({ phase: "old_revoked", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW") }), { mode: 0o600 });
    fs.symlinkSync(ext, s.jf);
    assert.throws(() => s.orch().recover(), /symlinked/);
    untouched(s, before);
    // loose-mode journal
    s = scene();
    before = { slots: active(s.rf).sort(), header: headerFp(s.sf) };
    fs.writeFileSync(s.jf, JSON.stringify({ phase: "both_accepted", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW") }), { mode: 0o644 });
    assert.throws(() => s.orch().recover(), /unsafe mode/);
    untouched(s, before);
    // wrong-owner journal (uid seam)
    s = scene();
    before = { slots: active(s.rf).sort(), header: headerFp(s.sf) };
    fs.writeFileSync(s.jf, JSON.stringify({ phase: "both_accepted", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW") }), { mode: 0o600 });
    const { __setGetuidForTest } = require("./rotation.ts");
    __setGetuidForTest(() => 12345);
    try {
      assert.throws(() => s.orch().recover(), /not owned/);
    } finally {
      __setGetuidForTest(null);
    }
    untouched(s, before);
    // malformed JSON
    s = scene();
    before = { slots: active(s.rf).sort(), header: headerFp(s.sf) };
    fs.writeFileSync(s.jf, "{ not json", { mode: 0o600 });
    assert.throws(() => s.orch().recover(), /not valid JSON/);
    untouched(s, before);
  });

  check("schema/cross-field validation — invalid combinations are refused, journal retained", () => {
    const craft = (o: any) => {
      const s = scene();
      fs.writeFileSync(s.jf, JSON.stringify(o), { mode: 0o600 });
      return s;
    };
    const base = { phase: "both_accepted", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW") };
    for (const [label, bad, re] of [
      ["invalid phase", { ...base, phase: "made_up" }, /phase is invalid/],
      ["equal fingerprints", { ...base, new_fp: fp("OLD") }, /fingerprints are equal/],
      ["malformed fingerprint", { ...base, old_fp: "sha256:xyz" }, /fingerprints are malformed/],
      ["malformed attempt nonce", { ...base, attempt: "NOT-HEX!" }, /attempt nonce is malformed/],
      ["missing attempt nonce", { phase: base.phase, old_fp: base.old_fp, new_fp: base.new_fp }, /attempt nonce is malformed/],
      ["negative watermark", { ...base, proof_since: -1 }, /watermark is invalid/],
      ["fractional watermark", { ...base, proof_since: 1.5 }, /watermark is invalid/],
      ["live_verified outside old_revoked", { ...base, phase: "claude_updated", live_verified: true }, /only legal in the terminal old_revoked/],
      ["malformed live_verified", { ...base, live_verified: "yes" }, /live_verified is malformed/],
    ] as const) {
      const s = craft(bad);
      assert.throws(() => s.orch().recover(), re as RegExp, label as string);
      assert.ok(fs.existsSync(s.jf), `${label}: journal retained`);
    }
  });

  check("an intermediate symlink (state -> external) can never route journal read or clear", () => {
    // the reproduced escape: <root>/state is a symlink to an external directory
    // holding a valid-looking terminal journal
    const s = scene();
    const before = { slots: active(s.rf).sort(), header: headerFp(s.sf) };
    const external = path.join(tmp, `ext-state-${k++}`);
    fs.mkdirSync(external, { mode: 0o700 });
    const extJournal = path.join(external, "journal.json");
    fs.writeFileSync(extJournal, JSON.stringify({ phase: "old_revoked", attempt: "abcd12", old_fp: fp("OLD"), new_fp: fp("NEW"), live_verified: true }), { mode: 0o600 });
    fs.rmSync(path.join(s.dir, "state"), { recursive: true });
    fs.symlinkSync(external, path.join(s.dir, "state"));
    // Read path: the external journal must never become state-machine authority
    assert.throws(() => s.orch().phase(), /path is unsafe/, "phase() refuses the symlinked intermediate");
    assert.throws(() => s.orch().recover(), /path is unsafe/, "recover() refuses the symlinked intermediate");
    // Clear path: finalize must never unlink the external file
    assert.throws(() => s.orch().finalize(), /path is unsafe/, "finalize() refuses the symlinked intermediate");
    assert.ok(fs.existsSync(extJournal), "external journal still exists after refused finalize");
    assert.strictEqual(fs.readFileSync(extJournal, "utf8").includes("old_revoked"), true, "external file byte-content untouched");
    // and nothing else moved
    assert.deepStrictEqual(active(s.rf).sort(), before.slots, "slots untouched");
    assert.strictEqual(headerFp(s.sf), before.header, "settings untouched");
  });

  check("a journal-clear fsync failure surfaces durability-unknown, never completion; retry converges", () => {
    const s = scene();
    const failing = new RotationOrchestrator(s.jf, new ReceiverFixture(s.rf), new SettingsFixture(s.sf), { trustedRoot: s.dir, __failClearFsync: true });
    failing.begin("NEW");
    failing.claudeUpdated();
    s.receiver.recordTraffic("NEW");
    failing.newProven();
    failing.oldRevoked();
    assert.throws(() => failing.finalize(), /durability is UNKNOWN.*recovery required/, "never reports successful finalization");
    // after repair (no injected failure), a retry converges and clears durably:
    // whether the unlink survived the crash or not, recovery reaches a clean end
    const o = s.orch();
    const r = o.recover();
    assert.ok(r === "idle" || r === "converged");
    if (o.phase() === "old_revoked") o.finalize();
    assert.ok(!fs.existsSync(s.jf), "journal durably cleared after repair");
  });

  console.log(`\nrotation: ${passed} checks passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
