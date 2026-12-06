// Hardened Claude hook writer proofs: no-follow read (symlink
// refusal), malformed-JSON refusal, missing-file create, foreign-hook
// preservation, and atomic write with no stray scratch.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert";
import { installClaudeHooks, uninstallClaudeHooks, LOCKED_HOOK_EVENTS, ClaudeSettingsError } from "./claude-hooks.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gman-hooks-"));
let k = 0;
const settingsAt = () => {
  const d = path.join(tmp, `s${k++}`);
  fs.mkdirSync(d, { mode: 0o700 });
  return path.join(d, "settings.json");
};
const cmdFor = (e: string) => `/x/current/bin/gman hook ${e}`;

try {
  check("install creates a missing settings.json with all locked-event hooks; idempotent", () => {
    const p = settingsAt();
    const r = installClaudeHooks(p, cmdFor, path.dirname(p));
    assert.strictEqual(r.addedEvents.length, LOCKED_HOOK_EVENTS.length);
    const doc = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.strictEqual(doc.hooks.PostToolUse[0].hooks[0].command, "/x/current/bin/gman hook PostToolUse");
    assert.strictEqual(installClaudeHooks(p, cmdFor, path.dirname(p)).addedEvents.length, 0, "idempotent second install");
    assert.deepStrictEqual(fs.readdirSync(path.dirname(p)).filter((f) => f !== "settings.json"), [], "no stray scratch");
  });

  check("uninstall removes only owned commands; foreign hooks preserved", () => {
    const p = settingsAt();
    fs.writeFileSync(p, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "foreign" }] }] } }));
    installClaudeHooks(p, cmdFor, path.dirname(p));
    const r = uninstallClaudeHooks(p, LOCKED_HOOK_EVENTS.map(cmdFor), path.dirname(p));
    assert.ok(r.removed >= LOCKED_HOOK_EVENTS.length);
    const doc = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.ok(doc.hooks.PreToolUse.some((g: any) => g.hooks.some((h: any) => h.command === "foreign")), "foreign hook preserved");
    assert.ok(!doc.hooks.PreToolUse.some((g: any) => g.hooks.some((h: any) => /gman hook/.test(h.command))), "owned hooks gone");
  });

  check("a symlinked settings file is refused, not followed", () => {
    const p = settingsAt();
    const real = path.join(path.dirname(p), "real.json");
    fs.writeFileSync(real, "{}");
    fs.symlinkSync(real, p);
    assert.throws(() => installClaudeHooks(p, cmdFor, path.dirname(p)), /symlinked settings/);
    assert.strictEqual(fs.readFileSync(real, "utf8"), "{}", "symlink target untouched");
  });

  check("malformed JSON is refused, never overwritten", () => {
    const p = settingsAt();
    fs.writeFileSync(p, "{ not json");
    assert.throws(() => installClaudeHooks(p, cmdFor, path.dirname(p)), /malformed/);
    assert.strictEqual(fs.readFileSync(p, "utf8"), "{ not json", "malformed file untouched");
  });

  check("a concurrent edit between read and write is refused (drift binding)", () => {
    const p = settingsAt();
    fs.writeFileSync(p, JSON.stringify({ hooks: {} }));
    // another process edits the file after we read it but before we write
    assert.throws(
      () => installClaudeHooks(p, cmdFor, path.dirname(p), { __beforeWrite: () => fs.writeFileSync(p, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "concurrent" }] }] } })) }),
      /concurrent edit/
    );
    // the concurrent edit is preserved, not clobbered
    assert.ok(JSON.parse(fs.readFileSync(p, "utf8")).hooks.PreToolUse.some((g: any) => g.hooks.some((h: any) => h.command === "concurrent")));
  });

  console.log(`\nclaude-hooks: ${passed} checks passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
