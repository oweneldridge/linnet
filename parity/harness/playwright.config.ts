import { defineConfig, devices } from "@playwright/test";

// Basalt's side of `parity/harness/run.mjs check`, which sets PARITY_RUN.
export default defineConfig({
  testDir: "./drivers",
  testMatch: "basalt.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: "list",
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
