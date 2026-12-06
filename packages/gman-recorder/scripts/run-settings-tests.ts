// Run every settings/secrets test file. Each *.test.ts
// executes its assertions on import and throws on failure.
import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function main() {
  const dir = path.resolve(import.meta.dirname, "../src/settings");
  const files = readdirSync(dir).filter((f) => f.endsWith(".test.ts")).sort();
  let failed = 0;
  for (const f of files) {
    console.log(`\n# ${f}`);
    try {
      await import(pathToFileURL(path.join(dir, f)).href);
    } catch (e) {
      console.error(`FAILED: ${f}\n`, e);
      failed++;
    }
  }
  console.log(`\n=== settings/secrets: ${files.length - failed}/${files.length} test files passed ===`);
  process.exit(failed ? 1 : 0);
}
void main();
