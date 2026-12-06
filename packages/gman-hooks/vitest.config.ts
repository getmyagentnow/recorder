import { defineConfig } from "vitest/config";

export default defineConfig({
  // Self-contained: this package has no CSS. An empty inline PostCSS config stops
  // Vitest from walking up and loading the repo-root postcss.config.js (which needs
  // tailwindcss — absent in an isolated package CI job).
  css: {
    postcss: { plugins: [] },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // The durability-lock suite races real child processes against wall-clock
    // lock staleness; parallel test files can starve a live holder's mtime
    // refresh long enough to fake a stale lock. Serialize files so timing
    // proofs run without cross-file CPU starvation.
    fileParallelism: false,
  },
});
