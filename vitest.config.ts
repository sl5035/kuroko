import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    projects: ["apps/*", "packages/*"],
    // `pnpm coverage`: every source file counts, one no test loads too. The test doubles are tests' own code, not the product's.
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**", "apps/desktop/src/**"],
      exclude: ["packages/core/src/testing/**"],
      reporter: ["text-summary", "html"],
      reportsDirectory: "coverage"
    }
  }
})
