import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SourceEvent } from "@kuroko/core/events"
import { onTestFinished } from "vitest"
import type { EvalHost } from "../src/cli"
import type { Happening } from "../src/world/timeline"
import type { World } from "../src/world/world"

/** A folder of the current test's own inside the system's temporary directory, removed when the test finishes. */
export function ownTempFolder(): string {
  const folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "kuroko-evals-"))
  onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true }))
  return folder
}

/** A stand-in for the process a command runs in: what the command writes is kept. */
export interface FakeHost {
  host: EvalHost
  /** Everything written to stdout so far. */
  stdout(): string
  /** Everything written to stderr so far. */
  stderr(): string
}

export function fakeHost(env: Record<string, string | undefined> = {}): FakeHost {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    host: { stdout: { write: (text) => stdout.push(text) }, stderr: { write: (text) => stderr.push(text) }, env },
    stdout: () => stdout.join(""),
    stderr: () => stderr.join("")
  }
}

/** The one item of a list; throws when the list holds none or several. */
export function only<T>(items: T[]): T {
  const [item] = items
  if (items.length !== 1 || item === undefined) throw new Error(`expected exactly one item, found ${items.length}`)
  return item
}

/** Where a value holds a list with an item in it that is no object, by its path: the formatter wants such a list on one line. */
export function plainLists(value: unknown, at: string): string[] {
  if (typeof value !== "object" || value === null) return []
  const inside = Object.entries(value).flatMap(([name, member]) => plainLists(member, `${at}.${name}`))
  return Array.isArray(value) && value.some((item) => typeof item !== "object" || item === null) ? [at, ...inside] : inside
}

/** The two items of a list, in order; throws when the list holds fewer or more. */
export function both<T>(items: T[]): [T, T] {
  const [first, second] = items
  if (items.length !== 2 || first === undefined || second === undefined)
    throw new Error(`expected exactly two items, found ${items.length}`)
  return [first, second]
}

/** The entries of one type in a world's timeline, oldest first. */
export function happenings<T extends Happening["type"]>(world: World, type: T): Extract<Happening, { type: T }>[] {
  return world.timeline.filter((happening): happening is Extract<Happening, { type: T }> => happening.type === type)
}

/** The calendar day of a time, YYYY-MM-DD. */
export function dayOf(time: string): string {
  return time.slice(0, 10)
}

/** Whether `text` holds `phrase` as whole words, in any case; like the keyword index, a word is a run of letters and digits. */
export function holds(text: string, phrase: string): boolean {
  return wholeWords(phrase).test(text)
}

/** What finds `phrase` in a text where `holds` finds it, so that the stretch found can be replaced. */
export function wholeWords(phrase: string): RegExp {
  const literal = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![A-Za-z0-9])${literal}(?![A-Za-z0-9])`, "i")
}

/**
 * What one version of an object can be searched by: its title and its text, where it has them, and the fields a tracker
 * shows beside them, each by its name; nothing once it is removed.
 */
export function searchableText(event: SourceEvent): string {
  if (event.op !== "upsert") return ""
  const title = "title" in event.payload ? [event.payload.title] : []
  const text = "text" in event.payload ? [event.payload.text] : []
  const fields = "fields" in event.payload ? Object.entries(event.payload.fields ?? {}).map(([name, value]) => `${name}: ${value}`) : []
  return [...title, ...text, ...fields].join("\n")
}
