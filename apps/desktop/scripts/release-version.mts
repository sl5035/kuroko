// The version a push to main is released under, for .github/workflows/release.yml:
//
//   node scripts/release-version.mts  -> prints the version, or nothing when a release's tag already names the commit checked out
//
// The first release takes package.json's version. Each later one takes the next patch after the latest release, unless
// package.json names a later version: a person writes one there to begin a new minor or major version.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** A release's tag: v, then the three numbers of its version. Any other tag is none of the releases'. */
const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/

type Version = readonly [number, number, number]

export interface ReleaseState {
  /** The version the app's package.json names. */
  packageVersion: string
  /** Every tag of the repository. */
  tags: readonly string[]
  /** The tags that name the commit to release. */
  tagsHere: readonly string[]
}

/** The version to release the commit under, or undefined when a release has it already: a run made again releases nothing twice. */
export function releaseVersion({ packageVersion, tags, tagsHere }: ReleaseState): string | undefined {
  if (tagsHere.some((tag) => RELEASE_TAG.test(tag))) return undefined
  const named = parsed(VERSION, packageVersion)
  if (named === undefined) throw new Error(`package.json's version ${JSON.stringify(packageVersion)} is not three numbers, such as 0.1.0.`)
  const latest = tags
    .map((tag) => parsed(RELEASE_TAG, tag))
    .filter((version) => version !== undefined)
    .sort(compared)
    .at(-1)
  if (latest === undefined || compared(named, latest) > 0) return named.join(".")
  return [latest[0], latest[1], latest[2] + 1].join(".")
}

function parsed(pattern: RegExp, text: string): Version | undefined {
  const match = pattern.exec(text)
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compared(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

function gitLines(...args: string[]): string[] {
  return execFileSync("git", args, { encoding: "utf8" })
    .split("\n")
    .filter((line) => line !== "")
}

if (import.meta.main) {
  const appPackage = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json")
  const { version } = JSON.parse(fs.readFileSync(appPackage, "utf8")) as { version: string }
  const next = releaseVersion({
    packageVersion: version,
    tags: gitLines("tag", "--list"),
    tagsHere: gitLines("tag", "--points-at", "HEAD")
  })
  if (next !== undefined) process.stdout.write(`${next}\n`)
}
