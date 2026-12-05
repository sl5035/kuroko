import { defineConfig } from "vitest/config"
import path from "node:path"

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // No test waits on real time, so this only ends one that hangs: long enough for a busy machine or a slow runner.
    testTimeout: 20_000
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src/renderer"),
      "@shared": path.resolve(import.meta.dirname, "src/shared"),
      electron: path.resolve(import.meta.dirname, "tests/electronStub.ts")
    }
  }
})
