// doctor fails loudly on a GMAN_REPO_HASH_KEY too short to be a key, whether it is
// set in doctor's environment or in the running recorder's.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoKeyChecks } from "./repo-key-check.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "gman-repokey-"));
let n = 0;
const ok = (cond: unknown, msg: string) => {
  assert.ok(cond, msg);
  n++;
};
try {
  ok(repoKeyChecks(root, false, {}).length === 0, "no key set: nothing to report");
  ok(repoKeyChecks(root, false, { GMAN_REPO_HASH_KEY: "a-long-enough-team-key" }).length === 0, "a valid key: nothing to report");
  const short = repoKeyChecks(root, false, { GMAN_REPO_HASH_KEY: "q7Zk-9x" });
  ok(short.length === 1 && short[0].status === "fail" && /16 characters/.test(short[0].detail), "a short key in doctor's env fails");
  ok(!JSON.stringify(short).includes("q7Zk-9x"), "the key value is never printed");

  fs.writeFileSync(path.join(root, "heartbeat.json"), JSON.stringify({ repoKeyProblem: "env_key_too_short" }));
  ok(repoKeyChecks(root, true, {})[0]?.status === "fail", "the running recorder's rejected key fails");
  ok(repoKeyChecks(root, false, {}).length === 0, "a stopped recorder's heartbeat is not read");
  console.log(`repo-key-check: ${n} checks passed`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
