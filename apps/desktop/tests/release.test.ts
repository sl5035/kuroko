import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { load } from "js-yaml"
import { describe, expect, it } from "vitest"
import { releaseVersion } from "../scripts/release-version.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const WORKFLOW = path.join(REPO_ROOT, ".github/workflows/release.yml")
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts/package-release.sh")

describe("the version a push to main is released under", () => {
  it("is package.json's at the first release", () => {
    expect(releaseVersion({ packageVersion: "0.1.0", tags: [], tagsHere: [] })).toBe("0.1.0")
  })

  it("is the next patch after the latest release", () => {
    expect(releaseVersion({ packageVersion: "0.1.0", tags: ["v0.1.0"], tagsHere: [] })).toBe("0.1.1")
    expect(releaseVersion({ packageVersion: "0.1.0", tags: ["v0.1.0", "v0.1.1", "v0.1.2"], tagsHere: [] })).toBe("0.1.3")
  })

  // Sorted as text, v0.1.9 would come after v0.1.10.
  it("finds the latest release by the numbers of its version, not by the order of its tag's letters", () => {
    expect(releaseVersion({ packageVersion: "0.1.0", tags: ["v0.1.10", "v0.1.9", "v0.1.11"], tagsHere: [] })).toBe("0.1.12")
    expect(releaseVersion({ packageVersion: "0.1.0", tags: ["v0.10.0", "v0.9.3", "v2.0.0", "v10.0.0"], tagsHere: [] })).toBe("10.0.1")
  })

  it("is package.json's once a person writes a version there that is later than the latest release", () => {
    expect(releaseVersion({ packageVersion: "0.2.0", tags: ["v0.1.0", "v0.1.4"], tagsHere: [] })).toBe("0.2.0")
    expect(releaseVersion({ packageVersion: "1.0.0", tags: ["v0.9.12"], tagsHere: [] })).toBe("1.0.0")
  })

  it("is the next patch when package.json names the latest release or an earlier one", () => {
    expect(releaseVersion({ packageVersion: "0.1.4", tags: ["v0.1.4"], tagsHere: [] })).toBe("0.1.5")
    expect(releaseVersion({ packageVersion: "0.1.0", tags: ["v0.3.2"], tagsHere: [] })).toBe("0.3.3")
  })

  it("counts no tag but v and three numbers", () => {
    const others = ["0.5.0", "v0.5", "v0.5.0-rc.1", "release-0.5.0", "v0.5.0.1", "xv0.5.0"]
    expect(releaseVersion({ packageVersion: "0.1.0", tags: [...others, "v0.1.0"], tagsHere: [] })).toBe("0.1.1")
  })

  // A run made again for a commit it released would otherwise release it once more, under the next version.
  it("is none when a release's tag names the commit already", () => {
    expect(releaseVersion({ packageVersion: "0.1.0", tags: ["v0.1.0", "v0.1.1"], tagsHere: ["v0.1.1"] })).toBeUndefined()
  })

  it("is not stopped by another tag on the commit", () => {
    expect(releaseVersion({ packageVersion: "0.1.0", tags: ["v0.1.0", "demo"], tagsHere: ["demo"] })).toBe("0.1.1")
  })

  it("is refused when package.json's version is not three numbers", () => {
    for (const packageVersion of ["0.1", "0.1.0-beta.1", "v0.1.0", ""]) {
      expect(() => releaseVersion({ packageVersion, tags: [], tagsHere: [] })).toThrow("is not three numbers")
    }
  })
})

describe("the release workflow", () => {
  const workflow = load(fs.readFileSync(WORKFLOW, "utf8")) as {
    on: Record<string, unknown>
    permissions: Record<string, string>
    concurrency: { "cancel-in-progress": boolean }
    jobs: { release: { "runs-on": string; steps: Array<{ run?: string; with?: Record<string, unknown> }> } }
  }
  const runs = workflow.jobs.release.steps.flatMap(({ run }) => run ?? [])

  it("runs on every push to main, and on nothing else", () => {
    expect(workflow.on).toEqual({ push: { branches: ["main"] } })
  })

  // The package script signs with Apple's tools and makes the image with hdiutil.
  it("runs on a Mac, and may write only the repository's contents, where the tag and the release go", () => {
    expect(workflow.jobs.release["runs-on"]).toMatch(/^macos-/)
    expect(workflow.permissions).toEqual({ contents: "write" })
  })

  it("lets a push wait for the release before it, so that the two cannot take one version", () => {
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false)
  })

  it("checks out every tag, which the version is chosen from", () => {
    expect(workflow.jobs.release.steps[0]?.with).toEqual({ "fetch-depth": 0 })
  })

  it("takes the version from the version script and packages with the package script", () => {
    expect(runs.some((run) => run.includes("node apps/desktop/scripts/release-version.mts"))).toBe(true)
    expect(runs.some((run) => run.includes("bash scripts/package-release.sh"))).toBe(true)
  })
})

describe("the package script", () => {
  // Only the release workflow runs it, on a Mac. Here bash reads it through without running any of it.
  it("is a script bash can read, and one that stops at the first command that fails", () => {
    execFileSync("bash", ["-n", PACKAGE_SCRIPT])
    expect(fs.readFileSync(PACKAGE_SCRIPT, "utf8")).toMatch(/^set -euo pipefail$/m)
  })

  it("refuses a version that is not three numbers before it builds anything", () => {
    for (const version of [[], ["0.1"], ["v0.1.0"], ["0.1.0", "0.1.1"]]) {
      expect(() => execFileSync("bash", [PACKAGE_SCRIPT, ...version], { stdio: "pipe" })).toThrow("as three numbers such as 0.1.1")
    }
  })
})
