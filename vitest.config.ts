import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 30_000,
    exclude: ["**/node_modules/**", "**/dist/**", "**/.claude/**", "**/evals/**"],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.{ts,tsx}", "site/*.ts", "scripts/*.ts"],
      exclude: ["**/*.test.{ts,tsx}", "**/test-helpers.ts"],
      reporter: ["text-summary", "json-summary", "json"],
      reportOnFailure: true,
      thresholds: { lines: -1981, branches: -2919 },
    },
  },
});
