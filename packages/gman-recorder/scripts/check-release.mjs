#!/usr/bin/env node
// Release gate for @gman-ai/recorder, run by .github/workflows/publish-recorder.yml before anything is built.
//
//   node scripts/check-release.mjs --version 0.1.0 [--publish --ref refs/tags/recorder-v0.1.0]
//
// Always: the version is valid semver, equals package.json, has a CHANGELOG section, and isn't on npm yet.
// With --publish (a real release) also: the run is on the tag recorder-v<version>, the tagged commit is on
// origin/main, and the CHANGELOG section is dated rather than "Unreleased".
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const version = opt("--version");
const publish = args.includes("--publish");
const ref = opt("--ref") ?? "";
const fail = [];
const ok = (msg) => console.log(`  ok  ${msg}`);

if (!version) {
  console.error("usage: check-release.mjs --version <x.y.z> [--publish --ref <git ref>]");
  process.exit(2);
}

if (!/^\d+\.\d+\.\d+$/.test(version)) fail.push(`"${version}" is not a plain x.y.z version`);
else ok(`version ${version} is x.y.z`);

if (pkg.version !== version) fail.push(`package.json says ${pkg.version}, not ${version}`);
else ok("matches package.json");

const changelog = fs.readFileSync(path.join(pkgRoot, "CHANGELOG.md"), "utf8");
const heading = new RegExp(`^## \\[${version.replace(/\./g, "\\.")}\\] - (\\d{4}-\\d{2}-\\d{2}|Unreleased)$`, "m").exec(changelog);
if (!heading) fail.push(`CHANGELOG.md has no "## [${version}] - <date>" section`);
else if (publish && heading[1] === "Unreleased") fail.push(`CHANGELOG.md section for ${version} still says Unreleased; put the release date`);
else ok(`CHANGELOG.md section: ${heading[1]}`);

if (publish) {
  const want = `refs/tags/recorder-v${version}`;
  if (ref !== want) fail.push(`a release must run from ${want}, not ${ref || "(no ref)"}`);
  else ok(`running from ${want}`);
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", "HEAD", "origin/main"], { stdio: "ignore" });
    ok("tagged commit is on origin/main");
  } catch {
    fail.push("the tagged commit is not on origin/main (fetch it, or tag a commit that was merged)");
  }
}

// Already published? npm prints the version if it exists and fails with E404 if not.
try {
  const out = execFileSync("npm", ["view", `${pkg.name}@${version}`, "version", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (out) fail.push(`${pkg.name}@${version} is already on npm`);
  else ok(`${pkg.name}@${version} is not on npm yet`);
} catch (err) {
  const text = `${err.stdout ?? ""}${err.stderr ?? ""}`;
  if (/E404|404 Not Found/.test(text)) ok(`${pkg.name}@${version} is not on npm yet`);
  else fail.push(`couldn't ask npm whether ${version} exists: ${text.split("\n").find((l) => l.trim()) ?? "no output"}`);
}

if (fail.length) {
  console.error(`\nRELEASE CHECK FAILED:\n  ${fail.join("\n  ")}`);
  process.exit(1);
}
console.log(`\nrelease check passed (${publish ? "publish" : "dry run"})`);
