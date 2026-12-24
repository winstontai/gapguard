import { readFileSync } from "node:fs";
import { parse } from "dotenv";
import { defineConfig } from "vitest/config";

// The template's values, so tests give the same answer whatever is in your own .env.
const env = parse(readFileSync(new URL(".env.example", import.meta.url)));

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/*.test.ts"], env, testTimeout: 20_000 } },
      // Each of these runs the whole app in its own process.
      { test: { name: "e2e", include: ["test/e2e/*.test.ts"], testTimeout: 45_000, hookTimeout: 20_000 } },
    ],
  },
});
