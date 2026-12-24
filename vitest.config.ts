import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/*.test.ts"] } },
      // Each of these runs the whole app in its own process.
      { test: { name: "e2e", include: ["test/e2e/*.test.ts"], testTimeout: 45_000, hookTimeout: 20_000 } },
    ],
  },
});
