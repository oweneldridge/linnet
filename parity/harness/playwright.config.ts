import { defineConfig, devices } from "@playwright/test";

// Linnet's side of `parity/harness/run.mjs check`, which sets PARITY_RUN.
export default defineConfig({
  testDir: "./drivers",
  testMatch: "linnet.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: "list",
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
