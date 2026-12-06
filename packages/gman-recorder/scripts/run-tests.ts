// Run every *.test.ts under src/. Each file executes its assertions
// on import and throws on failure.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

async function main() {
  const root = path.resolve(import.meta.dirname, "../src");
  const files = walk(root);
  let failed = 0;
  for (const f of files) {
    console.log(`\n# ${path.relative(root, f)}`);
    try {
      const mod = await import(pathToFileURL(f).href);
      // Sync test files execute on import; async ones export `run` to be awaited.
      if (typeof mod.run === "function") await mod.run();
    } catch (e) {
      console.error(`FAILED: ${path.relative(root, f)}\n`, e);
      failed++;
    }
  }
  console.log(`\n=== recorder tests: ${files.length - failed}/${files.length} test files passed ===`);
  process.exit(failed ? 1 : 0);
}
void main();
