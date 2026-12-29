import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: "../../test-results",
  timeout: 20_000,
  fullyParallel: true,
  workers: 4,
  reporter: [["list"]],
  use: {
    channel: "chrome",
    trace: "retain-on-failure",
  },
});
