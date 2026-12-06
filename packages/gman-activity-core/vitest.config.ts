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
  },
});
