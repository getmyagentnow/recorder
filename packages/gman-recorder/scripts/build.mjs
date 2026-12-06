// Self-contained artifact build.
// Bundle all application code + every non-built-in runtime dependency into one
// distributable JavaScript file. Only Node built-ins remain external. The
// published package declares zero runtime dependencies.
//
// Deterministic from a clean checkout: the internal engine packages are
// bundled from source (entry + alias), and the leaf registry deps that source
// imports (zod, postgres, jsonc-parser) are resolved from this
// package's own lockfile-backed node_modules via `nodePaths` — never ambient
// sibling installs.
//
// All diagnostics go to stderr so `npm pack --json` stdout stays clean.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const log = (...a) => console.error(...a); // stderr only
const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");
const repoPackages = path.resolve(pkgRoot, "..");
const nm = path.resolve(pkgRoot, "node_modules");
const req = createRequire(path.join(nm, "_.js"));

const entry = path.resolve(pkgRoot, "src/cli/main.ts");
const outfile = path.resolve(pkgRoot, "dist/gman.js");
const distDir = path.resolve(pkgRoot, "dist");
fs.mkdirSync(distDir, { recursive: true });

const result = await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node", // Node built-ins are external automatically
  target: "node22",
  format: "cjs",
  // The engine entry already carries a shebang, which esbuild preserves — do
  // Not add a banner shebang (would duplicate).
  legalComments: "none",
  logLevel: "warning",
  metafile: true,
  // Bundle the internal packages from source (no built dist / no sibling install).
  alias: {
    "@gman-ai/activity-core": path.resolve(repoPackages, "gman-activity-core/src/index.ts"),
    // The package's default entry is a UMD build whose internal requires esbuild
    // can't follow; its ESM build bundles cleanly.
    "jsonc-parser": path.join(nm, "jsonc-parser", "lib", "esm", "main.js"),
  },
  // Resolve leaf registry deps (zod/postgres/...) from this package's own
  // node_modules, so bundling files under ../gman-hooks/src is deterministic.
  nodePaths: [nm],
});

fs.chmodSync(outfile, 0o755);

// ---- bundled npm-package inventory (from the actual resolved inputs) ----
const inputs = Object.keys(result.metafile.inputs);
const bundled = new Set();
for (const p of inputs) {
  // Capture the deepest node_modules package (greedy `.*`) so the inventory is
  // independent of hoisting (a nested transitive is attributed to itself, not
  // its parent) — makes the list deterministic across clean/hoisted layouts.
  const m = p.match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)\//);
  if (m) bundled.add(m[1]);
}
fs.writeFileSync(path.join(distDir, "BUNDLED-PACKAGES.txt"), [...bundled].sort().join("\n") + "\n");

// ---- third-party license payload + inventory, fail on disagreement ----
const inventory = [];
const licenseChunks = [];
const missing = [];
for (const name of [...bundled].sort()) {
  let pj;
  let pkgDir;
  try {
    pj = req(`${name}/package.json`);
    pkgDir = path.dirname(req.resolve(`${name}/package.json`));
  } catch {
    // Packages whose "exports" don't expose package.json: read it from this package's node_modules.
    const direct = path.join(nm, name, "package.json");
    if (!fs.existsSync(direct)) {
      missing.push(`${name} (package.json unresolved)`);
      continue;
    }
    pj = JSON.parse(fs.readFileSync(direct, "utf8"));
    pkgDir = path.dirname(direct);
  }
  const licFile = fs
    .readdirSync(pkgDir)
    .find((f) => /^(LICENSE|LICENCE|COPYING)/i.test(f));
  const text = licFile ? fs.readFileSync(path.join(pkgDir, licFile), "utf8").trim() : null;
  const license = typeof pj.license === "string" ? pj.license : pj.license?.type ?? "UNKNOWN";
  if (!pj.version || license === "UNKNOWN") missing.push(`${name} (no version/license)`);
  inventory.push({ name, version: pj.version, license, licenseTextIncluded: Boolean(text) });
  licenseChunks.push(
    `## ${name} ${pj.version} (${license})\n\n` +
      (text ? text : `Upstream ships no standalone license file; SPDX license: ${license}.`) +
      "\n"
  );
}
if (missing.length) {
  log("BUILD FAILED: bundled packages missing license/inventory data:\n  - " + missing.join("\n  - "));
  process.exit(1);
}
fs.writeFileSync(path.join(distDir, "THIRD-PARTY-INVENTORY.json"), JSON.stringify(inventory, null, 2) + "\n");
fs.writeFileSync(
  path.join(distDir, "THIRD-PARTY-LICENSES.txt"),
  "GMAN recorder — bundled third-party licenses (generated)\n\n" + licenseChunks.join("\n") + "\n"
);

log(
  `bundled ${inputs.length} modules from ${bundled.size} npm packages -> dist/gman.js; ` +
    `license payload for ${inventory.length} packages (${inventory.filter((i) => i.licenseTextIncluded).length} with text files)`
);
