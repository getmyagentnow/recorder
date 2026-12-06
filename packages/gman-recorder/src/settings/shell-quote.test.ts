// shellQuote/shellJoin proofs: safe passthrough, hostile-path
// quoting, and a real `sh` round-trip that recovers the exact argv.
import { execFileSync } from "node:child_process";
import assert from "node:assert";
import { shellQuote, shellJoin } from "./shell-quote.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

// Recover argv by asking `sh` to print each positional arg on its own line.
function shArgv(cmd: string): string[] {
  const out = execFileSync("sh", ["-c", `for a in ${cmd}; do printf '%s\\n' "$a"; done`], { encoding: "utf8" });
  return out.length ? out.replace(/\n$/, "").split("\n") : [];
}

try {
  check("safe tokens pass through; empty + metacharacters are quoted", () => {
    assert.strictEqual(shellQuote("/usr/bin/gman"), "/usr/bin/gman");
    assert.strictEqual(shellQuote(""), "''");
    assert.strictEqual(shellQuote("a b"), "'a b'");
    assert.strictEqual(shellQuote("a'b"), "'a'\\''b'");
    assert.ok(/'/.test(shellQuote("$(rm -rf /)")), "command substitution is quoted");
  });

  check("sh round-trip recovers the exact argv for hostile paths", () => {
    for (const argv of [
      ["/home/user/.gman/bin/current/bin/gman", "hook", "PreToolUse"],
      ["/home/weird name/.gman/bin/current/bin/gman", "hook", "PostToolUse"],
      ["/x/$(touch /tmp/pwned)/bin/gman", "hook", "SessionStart"],
      ["/x/`id`/bin/gman", "hook", "SessionEnd"],
      ["/x/a';rm -rf ~;'/bin/gman", "hook", "SubagentStop"],
    ]) {
      assert.deepStrictEqual(shArgv(shellJoin(argv)), argv, `argv preserved: ${JSON.stringify(argv)}`);
    }
  });

  console.log(`\nshell-quote: ${passed} checks passed`);
} catch (e) {
  console.error(e);
  process.exit(1);
}
