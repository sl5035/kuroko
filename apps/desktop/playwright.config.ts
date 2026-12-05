import { defineConfig } from "@playwright/test"

// The tests start the real app, one at a time, so two runs never fight over the screen or a data folder.
export default defineConfig({
  testDir: "e2e",
  outputDir: "test-results",
  workers: 1,
  timeout: 60_000,
  reporter: "list"
})
