import fs from "node:fs"
import path from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import type { Connector } from "../../../src/connectors/contract"
import { SecretNotHeldError } from "../../../src/connectors/errors"
import { mintId } from "../../../src/connectors/localfs/manifest"
import { CONNECTORS, createConnector } from "../../../src/connectors/registry"
import { isoTime } from "../../../src/ingest/encoding"
import { connectorSuite, type RecordedVersion, tempHome, type TestPlatform } from "../../../src/testing/index"

/** A moment after every file of the folder was last written: the suite's syncs run then. */
const AT = "2026-12-01T00:00:00.000Z"
/** A moment between the files' times: two files that can be read were last written after it. */
const DURING = "2026-11-01T00:00:00.000Z"
/** Made-up words in a file's name and at the beginning of a file's text, which no log record or error may hold. */
const IN_A_NAME = "marten-quay"
const IN_A_TEXT = "tamarind-vault"

/** Each file of the folder, from the folder, with what it holds and when it was last written. */
const FILES: ReadonlyArray<{ name: string; content: string | Buffer; at: string }> = [
  { name: "agenda.md", content: "# Agenda\n\nThe review of the rollout plan, then the budget.\n", at: "2026-10-01T09:00:00.000Z" },
  { name: `${IN_A_NAME} minutes.md`, content: "# Minutes\n\nThe rollout waits on QRT-5010.\n", at: "2026-10-08T09:00:00.000Z" },
  { name: "notes/standup.txt", content: `${IN_A_TEXT} ships on Thursday.\nThe review moved to Friday.\n`, at: "2026-10-15T09:00:00.000Z" },
  {
    name: "notes/design.markdown",
    content: "# Design\n\nOne manifest a stream, written whole by each batch.\n",
    at: "2026-10-22T09:00:00.000Z"
  },
  // A NUL among its first bytes: it is no text, and the one item of the folder that cannot be read.
  { name: "tally.txt", content: Buffer.from("tally\u0000count\n"), at: "2026-10-29T09:00:00.000Z" },
  { name: "plans/q4.md", content: "# Plan for Q4\n\nShip the folder reader.\n", at: "2026-11-10T09:00:00.000Z" },
  { name: "retro.md", content: "# Retro\n\nThe rollout went well.\n", at: "2026-11-20T09:00:00.000Z" }
]
const WRONG = "tally.txt"

// Made as the file is collected and removed once its tests have run: the suite builds the connector afresh for each sync.
const home = tempHome()
afterAll(() => home.remove())
/** The folder the account reads, and a folder beside it that holds each file not yet written at the platform's moment. */
const folder = path.join(home.home, "Team notes")
const later = path.join(home.home, "later")
for (const { name, content, at } of FILES) {
  const file = path.join(folder, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  fs.utimesSync(file, new Date(at), new Date(at))
}

/** A file's version as the folder's whole stream names it, read off the file's own lstat once its time is set. */
function versionOf(name: string): RecordedVersion {
  const { ino, birthtimeMs, mtimeMs } = fs.lstatSync(path.join(folder, name))
  return { source: "localfs", objectId: mintId(".", { inode: ino, createdAt: birthtimeMs }), sourceVersion: isoTime(mtimeMs) }
}

const HOLDS = FILES.filter(({ name }) => name !== WRONG).map(({ name }) => versionOf(name))
const { objectId: wrongId } = versionOf(WRONG)

/**
 * Puts in the folder each file written by the platform's moment, and beside it every other, by a rename that keeps a file's
 * inode and birth time and so its id; then builds the connector as a core builds it.
 */
function build(platform: TestPlatform): Connector {
  for (const { name, at } of FILES) {
    const [from, to] = Date.parse(at) <= platform.clock.now() ? [later, folder] : [folder, later]
    const target = path.join(to, name)
    if (fs.existsSync(target)) continue
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.renameSync(path.join(from, name), target)
  }
  const { files, http, sockets, workers, clock, logger } = platform
  return createConnector(CONNECTORS, "localfs", {
    // Batches of three, so that a sync can be stopped between them.
    config: { containers: ["."], since: null, options: { path: folder, batchSize: 3 } },
    files,
    http,
    sockets,
    workers,
    clock,
    logger,
    // A folder holds no credential, and its connector asks for none.
    secret: (slot) => Promise.reject(new SecretNotHeldError(slot))
  })
}

// A folder shows only what it holds now: what was edited, deleted or renamed before a read is the connector's own tests' to show.
describe("the localfs connector, on a folder made by its test", () => {
  connectorSuite(test, {
    build,
    hosts: [],
    rateProfile: null,
    recorded: {
      at: AT,
      during: DURING,
      holds: HOLDS,
      // A folder takes no credential: the check names nobody, and offers the folder whole.
      credential: { identity: null, containers: ["."] },
      wrongItem: { failures: [{ source: "localfs", kind: "document", objectId: wrongId }], unstored: [] },
      planted: [IN_A_NAME, IN_A_TEXT]
    }
  })

  // The suite finds only what the folder plants, and a log written in a hurry holds a file's name or the first words of its text.
  test("its folder plants a text in a file's name and at the beginning of a text", () => {
    const texts = FILES.map(({ content }) => content.toString())

    expect(FILES.some(({ name }) => name.includes(IN_A_NAME))).toBe(true)
    expect(texts.some((text) => text.startsWith(IN_A_TEXT))).toBe(true)
    // Two of the files that can be read were written after the moment inside the folder's history, and the others before it.
    expect(HOLDS.map(({ sourceVersion }) => sourceVersion > DURING)).toEqual([false, false, false, false, true, true])
  })
})
