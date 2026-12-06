#!/usr/bin/env node
// Publish gate for @gman-ai/recorder. Fails (exit 1) unless:
//   - the tarball holds exactly the allowlisted files (nothing else),
//   - no packed file contains secret material, local paths, or captured data,
//   - package.json has no install-time lifecycle scripts,
//   - the README quickstart has three steps or fewer.
// Packs into a temp dir; publishes nothing. With --keep <dir>, a tarball that passes is copied there with its
// integrity in tarball.json, so the release workflow publishes exactly the bytes checked here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const fail = [];

const ALLOW = new Set(["package.json", "README.md", "LICENSE", "SECURITY.md", "CHANGELOG.md", "docs/postgres.md", "THIRD-PARTY-NOTICES.md", "dist/gman.js", "dist/BUNDLED-PACKAGES.txt", "dist/THIRD-PARTY-INVENTORY.json", "dist/THIRD-PARTY-LICENSES.txt"]);

for (const s of ["preinstall", "install", "postinstall", "prepare", "preprepare", "postprepare"]) {
  if (pkg.scripts?.[s]) fail.push(`package.json has an install-time "${s}" script`);
}
if (pkg.private) fail.push("package.json is private: true");
if (pkg.dependencies && Object.keys(pkg.dependencies).length) fail.push(`runtime dependencies present: ${Object.keys(pkg.dependencies).join(", ")}`);

const dest = fs.mkdtempSync(path.join(os.tmpdir(), "gman-pack-"));
try {
  const out = execFileSync("npm", ["pack", "--json", "--pack-destination", dest], { cwd: pkgRoot, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const info = JSON.parse(out.slice(out.indexOf("[")))[0];
  const files = info.files.map((f) => f.path).sort();
  console.log(`tarball ${info.filename}: ${files.length} files, ${info.size} bytes packed, ${info.unpackedSize} unpacked`);
  for (const f of files) console.log(`  ${f}`);
  for (const f of files) if (!ALLOW.has(f)) fail.push(`unexpected file in tarball: ${f}`);
  for (const f of ALLOW) if (!files.includes(f)) fail.push(`expected file missing from tarball: ${f}`);

  const unpack = path.join(dest, "x");
  fs.mkdirSync(unpack);
  execFileSync("tar", ["-xzf", path.join(dest, info.filename), "-C", unpack]);
  const NEVER = [
    { what: "an API key", re: /gman_(dev|live)_sk_[0-9a-f]{32}/ },
    { what: "a loopback secret header value", re: /x-gman-local-secret=[A-Za-z0-9_-]{20,}/ },
    { what: "a local macOS home path", re: /\/Users\/[a-z][a-z0-9_-]+\//i },
    { what: "a local Linux home path", re: /\/home\/[a-z][a-z0-9_-]+\//i },
    { what: "a private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { what: "an Anthropic or OpenAI key", re: /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/ },
    { what: "a captured Claude session id", re: /"session_id":\s*"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/ },
  ];
  const BAD_NAME = /(^|\/)(\.env(\..*)?|records\.log.*|outbox\.log|terminal\.idx|credentials\.json|consent\.json|.*\.pem|.*\.key|.*\.jsonl)$/;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const file of walk(unpack)) {
    const rel = path.relative(path.join(unpack, "package"), file);
    if (BAD_NAME.test(rel)) fail.push(`forbidden file name in tarball: ${rel}`);
    const text = fs.readFileSync(file, "utf8");
    for (const n of NEVER) {
      const m = n.re.exec(text);
      if (m) fail.push(`${rel} contains ${n.what} (at offset ${m.index})`);
    }
  }

  const readme = fs.readFileSync(path.join(unpack, "package", "README.md"), "utf8");
  const quick = /## Quickstart\n([\s\S]*?)(\n## |\n*$)/.exec(readme);
  if (!quick) fail.push("README has no Quickstart section");
  else {
    const steps = quick[1].split("\n").filter((l) => /^\d+\.\s/.test(l)).length;
    console.log(`README quickstart: ${steps} step(s)`);
    if (steps === 0 || steps > 3) fail.push(`README quickstart has ${steps} steps (want 1-3)`);
  }
  const keepAt = process.argv.indexOf("--keep");
  if (keepAt >= 0 && !fail.length) {
    const keep = path.resolve(process.argv[keepAt + 1] ?? "");
    fs.mkdirSync(keep, { recursive: true });
    fs.copyFileSync(path.join(dest, info.filename), path.join(keep, info.filename));
    fs.writeFileSync(path.join(keep, "tarball.json"), JSON.stringify({ file: info.filename, integrity: info.integrity, shasum: info.shasum }, null, 2) + "\n");
    console.log(`kept ${info.filename} (${info.integrity}) in ${keep}`);
  }
} finally {
  fs.rmSync(dest, { recursive: true, force: true });
}

if (fail.length) {
  console.error("\nPACK CHECK FAILED:\n  " + fail.join("\n  "));
  process.exit(1);
}
console.log("\npack check passed");
