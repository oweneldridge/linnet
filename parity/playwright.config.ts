import { defineConfig, devices } from "@playwright/test";

// Linnet's half of a parity run (see parity/rename.md). Needs `npx vite build`
// and `cargo build -p linnet-server`, and PARITY_RUN set to the run folder.
export default defineConfig({
  testDir: ".",
  testMatch: "linnet.spec.ts",
  workers: 1,
  reporter: "list",
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
