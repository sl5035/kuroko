import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    name: "protocol",
    include: ["test/**/*.test.ts"],
    environment: "node",
    // No test waits on real time, so this only ends one that hangs: long enough for a busy machine or a slow runner.
    testTimeout: 20_000
  }
})
