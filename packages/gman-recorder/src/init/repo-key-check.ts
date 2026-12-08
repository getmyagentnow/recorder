// A GMAN_REPO_HASH_KEY that is too short is rejected rather than quietly replaced by
// this machine's key: sessions then carry no repository ids, and doctor says why.
// Checked in doctor's own environment and in the running recorder's (its heartbeat),
// since the two can differ.
import fs from "node:fs";
import path from "node:path";
import { repoKeyProblem } from "../../../gman-hooks/src/capture/repo-info.ts";
import type { Check } from "./doctor.ts";

export function repoKeyChecks(root: string, running: boolean, env: NodeJS.ProcessEnv): Check[] {
  let daemon: unknown;
  if (running) {
    try {
      daemon = JSON.parse(fs.readFileSync(path.join(root, "heartbeat.json"), "utf8"))?.repoKeyProblem;
    } catch {
      daemon = undefined;
    }
  }
  if (!repoKeyProblem(env) && daemon !== "env_key_too_short") return [];
  return [{
    status: "fail",
    label: "repository key",
    detail: "GMAN_REPO_HASH_KEY is shorter than 16 characters, so sessions are recorded without repository or branch ids",
    fix: "set GMAN_REPO_HASH_KEY to a random value of 16 characters or more (the same on every machine you want grouped), or unset it to use this machine's key",
  }];
}
