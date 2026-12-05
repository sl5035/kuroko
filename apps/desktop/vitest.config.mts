import { defineConfig } from "vitest/config"
import path from "node:path"

export default defineConfig({
  test: { include: ["tests/**/*.test.ts"], environment: "node" },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src/renderer"),
      "@shared": path.resolve(import.meta.dirname, "src/shared"),
      electron: path.resolve(import.meta.dirname, "tests/electronStub.ts")
    }
  }
})
