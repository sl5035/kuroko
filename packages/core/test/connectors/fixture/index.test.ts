import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import type { Batch, Connector, ItemFailure, SourceEvent, SyncWindow } from "../../../src/connectors/contract"
import { createFixtureConnector } from "../../../src/connectors/fixture/index"
import { FileOutsideRootError } from "../../../src/platform/files"
import { createTestPlatform } from "../../../src/testing/index"
import { ownTempHome } from "../../platform/support"

/** A window that holds nothing back. */
const OPEN: SyncWindow = { end: "9999-12-31T23:59:59.999Z" }
/** A signal nothing aborts. */
const NEVER = new AbortController().signal

/** The time `minutes` after nine on a made-up morning, in the form events carry. */
function at(minutes: number): string {
  return new Date(Date.UTC(2026, 2, 2, 9, minutes)).toISOString()
}

/** A made-up chat message that happened `minutes` after nine. */
function message(objectId: string, minutes: number): SourceEvent {
  return {
    source: "slack",
    kind: "message",
    objectId,
    sourceVersion: at(minutes),
    op: "upsert",
    via: "backfill",
    occurredAt: at(minutes),
    actorRef: "U01",
    visibility: "public",
    payload: {
      url: null,
      createdAt: at(minutes),
      authorName: "Robin Sample",
      containerId: "C01",
      containerName: "launch",
      parentId: null,
      text: `made-up message ${objectId}`
    }
  }
}

/** A made-up issue that happened `minutes` after nine. */
function issue(key: string, minutes: number): SourceEvent {
  return {
    source: "linear",
    kind: "issue",
    objectId: key,
    sourceVersion: at(minutes),
    op: "upsert",
    via: "backfill",
    occurredAt: at(minutes),
    actorRef: null,
    visibility: "private",
    payload: {
      url: `https://tracker.example.invalid/issue/${key}`,
      createdAt: at(minutes),
      authorName: null,
      key,
      title: `made-up issue ${key}`,
      text: "",
      containerId: null,
      fields: { state: "started", estimate: 3 },
      changes: []
    }
  }
}

/** Messages m0, m1, ... one minute apart, starting at nine. */
function messages(count: number): SourceEvent[] {
  return Array.from({ length: count }, (_, n) => message(`m${n}`, n))
}

/** One line for each item, each ended by a line break: an object is written as JSON, text as it stands. */
function lines(...items: (object | string)[]): string {
  return items.map((item) => `${typeof item === "string" ? item : JSON.stringify(item)}\n`).join("")
}

/** Makes a workspace folder in the test's own temporary folder, holding a file of the given text under each name. */
function workspace(files: Record<string, string>): string {
  const folder = path.join(ownTempHome().home, "workspace")
  fs.mkdirSync(folder)
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text)
  return folder
}

function connectorOn(folder: string, batchSize?: number): Connector {
  return createFixtureConnector({ files: createTestPlatform().files(folder), batchSize })
}

async function collect(batches: AsyncIterable<Batch>): Promise<Batch[]> {
  const collected: Batch[] = []
  for await (const batch of batches) collected.push(batch)
  return collected
}

/** The cursor that stands after the first `count` lines of a file: their number, and the hash of those lines as the file holds them. */
function cursorAfter(text: string, count: number): { line: number; hash: string } {
  return { line: count, hash: createHash("sha256").update(text.split("\n").slice(0, count).join("\n")).digest("hex") }
}

/** Each batch with its cursor told as the number of lines it stands after, for the tests that are about how far a run read. */
function byLine(batches: Batch[]) {
  return batches.map((batch) => ({ ...batch, cursor: z.object({ line: z.number() }).parse(batch.cursor) }))
}

/** The failure a line gives when it names nothing of its object, so that its line number stands in. */
function unnamed(lineNumber: number): ItemFailure {
  return { source: "fixture", kind: "unknown", objectId: String(lineNumber), reason: "invalid_event" }
}

describe("createFixtureConnector", () => {
  test("is the fixture source: it resumes from a cursor, its objects change, and it neither pushes, lists ids nor reads an item by id", () => {
    const connector = connectorOn(workspace({}))

    expect(connector.source).toBe("fixture")
    expect(connector.capabilities).toEqual({ incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 })
    expect(connector.fetch).toBeUndefined()
    expect(connector.listIds).toBeUndefined()
    expect(connector.subscribe).toBeUndefined()
  })

  test("its streams are the .jsonl files of the folder, named without the extension and sorted", async () => {
    const folder = workspace({
      "slack.jsonl": "",
      "linear.jsonl": "",
      "a.jsonl": "",
      "a-b.jsonl": "",
      "notes.txt": "",
      "old.jsonl.bak": "",
      jsonl: "",
      ".jsonl": ""
    })
    fs.mkdirSync(path.join(folder, "nested"))
    fs.writeFileSync(path.join(folder, "nested", "inner.jsonl"), "")

    expect(await connectorOn(folder).streams()).toEqual(["a", "a-b", "linear", "slack"])
  })

  test("a hidden file is no stream: not one a system keeps beside another, nor the lock of an editor that has one open", async () => {
    const folder = workspace({ "slack.jsonl": "", ".docs.jsonl": lines(message("m0", 0)), "._slack.jsonl": "made-up bytes" })
    // The lock is a link that leads nowhere, named after the file it guards.
    fs.symlinkSync("robin@host.example.4242:1790000000", path.join(folder, ".#slack.jsonl"))

    expect(await connectorOn(folder).streams()).toEqual(["slack"])
  })

  test("a folder with no .jsonl file has no streams", async () => {
    expect(await connectorOn(workspace({ "readme.md": "made-up" })).streams()).toEqual([])
  })

  test("its check finds nothing wrong, names nobody, and offers every stream of the folder as a container, named as the stream is", async () => {
    // Sorted as files, the archive would come first: the containers come in the order of the streams' own names.
    const connector = connectorOn(
      workspace({
        "tracker.jsonl": "",
        "chat.jsonl": lines(message("m0", 0)),
        "chat-archive.jsonl": "",
        ".chat.jsonl": "",
        "notes.txt": ""
      })
    )

    const checked = await connector.check(NEVER)

    expect(checked).toEqual({
      problem: null,
      identity: null,
      missing: [],
      containers: [
        { id: "chat", name: "chat", visibility: "public" },
        { id: "chat-archive", name: "chat-archive", visibility: "public" },
        { id: "tracker", name: "tracker", visibility: "public" }
      ],
      expiresAt: null
    })
    expect(checked.containers.map((container) => container.id)).toEqual(await connector.streams())
  })

  test("its check offers no container in a folder with no .jsonl file, and still finds nothing wrong", async () => {
    expect(await connectorOn(workspace({ "readme.md": "made-up" })).check(NEVER)).toEqual({
      problem: null,
      identity: null,
      missing: [],
      containers: [],
      expiresAt: null
    })
  })

  test("its check fails as the file system does once the folder is gone, as the listing of its streams does", async () => {
    const folder = workspace({ "chat.jsonl": "" })
    const connector = connectorOn(folder)
    fs.rmSync(folder, { recursive: true })

    await expect(connector.check(NEVER)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(connector.streams()).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("told which streams to read, it reads those of them the folder holds and no other, in the order of their names", async () => {
    const files = createTestPlatform().files(workspace({ "tracker.jsonl": "", "chat.jsonl": "", "docs.jsonl": "" }))

    const connector = createFixtureConnector({ files, containers: ["tracker", "chat", "gone"] })

    expect(await connector.streams()).toEqual(["chat", "tracker"])
  })

  test("told to read no stream it has none, and its check still offers every stream of the folder", async () => {
    const files = createTestPlatform().files(workspace({ "tracker.jsonl": "", "chat.jsonl": "" }))

    const connector = createFixtureConnector({ files, containers: [] })

    expect(await connector.streams()).toEqual([])
    expect((await connector.check(NEVER)).containers.map((container) => container.id)).toEqual(["chat", "tracker"])
  })

  test("yields a stream's events in file order, in batches of its batch size, each with the cursor after its last line", async () => {
    const [first, second, third, fourth, fifth] = [message("a", 0), message("b", 1), message("c", 2), message("d", 3), message("e", 4)]
    const text = lines(first, second, third, fourth, fifth)
    const connector = connectorOn(workspace({ "chat.jsonl": text }), 2)

    expect(await collect(connector.sync("chat", null, OPEN, NEVER))).toEqual([
      { events: [first, second], cursor: cursorAfter(text, 2), failures: [], progress: { done: 2, total: 5 } },
      { events: [third, fourth], cursor: cursorAfter(text, 4), failures: [], progress: { done: 4, total: 5 } },
      { events: [fifth], cursor: cursorAfter(text, 5), failures: [] }
    ])
  })

  test("says how many of the file's lines each batch that leaves more to read has gone through, from a cursor too", async () => {
    const text = lines(...messages(6))
    const connector = connectorOn(workspace({ "chat.jsonl": text }), 2)

    const resumed = await collect(connector.sync("chat", cursorAfter(text, 1), OPEN, NEVER))

    expect(resumed.map((batch) => batch.progress)).toEqual([{ done: 3, total: 6 }, { done: 5, total: 6 }, undefined])
  })

  test("its cursor is the number of lines it stands after and the hash of those lines, which is what tells a rewritten file", async () => {
    const [first, second] = [message("a", 0), message("b", 1)]
    const connector = connectorOn(workspace({ "chat.jsonl": lines(first, second) }), 1)
    const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex")

    const batches = await collect(connector.sync("chat", null, OPEN, NEVER))

    expect(batches.map((batch) => batch.cursor)).toEqual([
      { line: 1, hash: hashOf(JSON.stringify(first)) },
      { line: 2, hash: hashOf(`${JSON.stringify(first)}\n${JSON.stringify(second)}`) }
    ])
  })

  test("holds 50 events in a batch unless it is given another size", async () => {
    const connector = connectorOn(workspace({ "chat.jsonl": lines(...messages(120)) }))

    const batches = await collect(connector.sync("chat", null, OPEN, NEVER))

    expect(batches.map((batch) => batch.events.length)).toEqual([50, 50, 20])
    expect(byLine(batches).map((batch) => batch.cursor)).toEqual([{ line: 50 }, { line: 100 }, { line: 120 }])
  })

  test("takes no more lines into a batch than its size, whether they are events or not: a long run of bad lines is not one batch", async () => {
    const bad = Array.from({ length: 120 }, (_, n) => `not an event ${n}`)
    const mixed = lines(message("a", 0), "not an event", message("b", 1), message("c", 2))

    const allBad = await collect(connectorOn(workspace({ "chat.jsonl": lines(...bad) })).sync("chat", null, OPEN, NEVER))
    const some = await collect(connectorOn(workspace({ "chat.jsonl": mixed }), 2).sync("chat", null, OPEN, NEVER))

    expect(allBad.map((batch) => batch.failures.length)).toEqual([50, 50, 20])
    expect(byLine(allBad).map((batch) => batch.cursor)).toEqual([{ line: 50 }, { line: 100 }, { line: 120 }])
    expect(byLine(some).map((batch) => [batch.events.length, batch.failures.length, batch.cursor.line])).toEqual([
      [1, 1, 2],
      [2, 0, 4]
    ])
  })

  test("reads each stream from its own file", async () => {
    const chat = [message("m0", 0), message("m1", 5)]
    const tracker = [issue("LAB-1", 2), issue("LAB-2", 3), issue("LAB-1", 4)]
    const connector = connectorOn(workspace({ "chat.jsonl": lines(...chat), "tracker.jsonl": lines(...tracker) }))

    expect(await connector.streams()).toEqual(["chat", "tracker"])
    expect(byLine(await collect(connector.sync("chat", null, OPEN, NEVER)))).toEqual([{ events: chat, cursor: { line: 2 }, failures: [] }])
    expect(byLine(await collect(connector.sync("tracker", null, OPEN, NEVER)))).toEqual([
      { events: tracker, cursor: { line: 3 }, failures: [] }
    ])
  })

  test("resumed from any cursor it yielded, it gives exactly what followed that cursor", async () => {
    const events = messages(7)
    const text = lines(...events.slice(0, 2), "", "not an event", ...events.slice(2, 5), "   ", ...events.slice(5), "also not an event")
    const connector = connectorOn(workspace({ "chat.jsonl": text }), 2)

    const whole = await collect(connector.sync("chat", null, OPEN, NEVER))

    expect(whole.flatMap((batch) => batch.events)).toEqual(events)
    expect(whole.map((batch) => batch.cursor)).toEqual([2, 5, 7, 10, 11].map((count) => cursorAfter(text, count)))
    for (const [index, batch] of whole.entries()) {
      const rest = await collect(connector.sync("chat", batch.cursor, OPEN, NEVER))
      expect(rest, `resumed from the cursor of batch ${index}`).toEqual(whole.slice(index + 1))
    }
  })

  test("from a cursor of n lines it gives the events on the lines after the nth, and from no cursor all of them", async () => {
    const events = messages(6)
    const text = lines(...events)
    const connector = connectorOn(workspace({ "chat.jsonl": text }), 4)

    for (let consumed = 0; consumed <= events.length + 1; consumed++) {
      const rest = await collect(connector.sync("chat", cursorAfter(text, consumed), OPEN, NEVER))
      expect(
        rest.flatMap((batch) => batch.events),
        `after ${consumed} lines`
      ).toEqual(events.slice(consumed))
    }
    expect(await collect(connector.sync("chat", null, OPEN, NEVER))).toEqual(
      await collect(connector.sync("chat", cursorAfter(text, 0), OPEN, NEVER))
    )
  })

  test("picks up the lines added to a file since its cursor was taken", async () => {
    const [first, second, third] = [message("a", 0), message("b", 1), message("c", 2)]
    const folder = workspace({ "chat.jsonl": lines(first) })
    const connector = connectorOn(folder)
    const [before] = await collect(connector.sync("chat", null, OPEN, NEVER))
    fs.appendFileSync(path.join(folder, "chat.jsonl"), lines(second, third))

    expect(before).toEqual({ events: [first], cursor: cursorAfter(lines(first), 1), failures: [] })
    expect(await collect(connector.sync("chat", before?.cursor ?? null, OPEN, NEVER))).toEqual([
      { events: [second, third], cursor: cursorAfter(lines(first, second, third), 3), failures: [] }
    ])
  })

  test.each([
    ["has a line put in before the place its cursor stands at", (m: SourceEvent[]) => [m[0], message("new", 9), m[1], m[2]]],
    ["has a line it had read changed", (m: SourceEvent[]) => [m[0], { ...m[1], visibility: "private" }, m[2]]],
    ["has lost lines it had read, and gained one since", (m: SourceEvent[]) => [m[0], m[2], message("new", 9)]],
    ["is shorter than the lines its cursor covers", (m: SourceEvent[]) => [m[0]]]
  ])("reads a file again from its start when it %s, so that no line is passed over", async (_what, rewritten) => {
    const first = messages(3)
    const folder = workspace({ "chat.jsonl": lines(...first) })
    const connector = connectorOn(folder)
    const cursor = (await collect(connector.sync("chat", null, OPEN, NEVER))).at(-1)?.cursor ?? null
    const now = rewritten(first).flatMap((event) => (event === undefined ? [] : [event]))
    fs.writeFileSync(path.join(folder, "chat.jsonl"), lines(...now))

    const again = await collect(connector.sync("chat", cursor, OPEN, NEVER))

    expect(again).toEqual([{ events: now, cursor: cursorAfter(lines(...now), now.length), failures: [] }])
    expect(await collect(connector.sync("chat", again.at(-1)?.cursor ?? null, OPEN, NEVER))).toEqual([])
  })

  test("a last line that is cut short, as one still being written is, is left for a later run and not reported", async () => {
    const [first, second, third] = [message("a", 0), message("b", 1), message("c", 2)]
    const whole = lines(first, second, third)
    const folder = workspace({ "chat.jsonl": whole.slice(0, -40) })
    const connector = connectorOn(folder)

    const early = await collect(connector.sync("chat", null, OPEN, NEVER))
    fs.writeFileSync(path.join(folder, "chat.jsonl"), whole)

    expect(early).toEqual([{ events: [first, second], cursor: cursorAfter(whole, 2), failures: [] }])
    expect(await collect(connector.sync("chat", early[0]?.cursor ?? null, OPEN, NEVER))).toEqual([
      { events: [third], cursor: cursorAfter(whole, 3), failures: [] }
    ])
  })

  test("a last line that is not an event is reported once a line break ends it, and not before", async () => {
    const first = message("a", 0)
    const folder = workspace({ "chat.jsonl": `${lines(first)}not an event` })
    const connector = connectorOn(folder)

    const unfinished = await collect(connector.sync("chat", null, OPEN, NEVER))
    fs.appendFileSync(path.join(folder, "chat.jsonl"), "\n")

    expect(byLine(unfinished)).toEqual([{ events: [first], cursor: { line: 1 }, failures: [] }])
    expect(byLine(await collect(connector.sync("chat", unfinished[0]?.cursor ?? null, OPEN, NEVER)))).toEqual([
      { events: [], cursor: { line: 2 }, failures: [unnamed(2)] }
    ])
  })

  test("a line that is not an event becomes a failure named by what it says of its object, or else by its line number", async () => {
    const [first, last] = [message("m0", 0), message("m9", 9)]
    const text = lines(
      first,
      "not JSON {",
      { source: "linear", kind: "issue", objectId: "LAB-7", op: "upsert" },
      { source: "", kind: 7, objectId: "" },
      [1, 2],
      '"only text"',
      "null",
      { ...message("m1", 1), reactions: 3 },
      { ...message("m2", 2), occurredAt: "2026-03-02 09:02" },
      { ...message("m3", 3), payload: null },
      last
    )
    const connector = connectorOn(workspace({ "chat.jsonl": text }))

    expect(byLine(await collect(connector.sync("chat", null, OPEN, NEVER)))).toEqual([
      {
        events: [first, last],
        cursor: { line: 11 },
        failures: [
          unnamed(2),
          { source: "linear", kind: "issue", objectId: "LAB-7", reason: "invalid_event" },
          unnamed(4),
          unnamed(5),
          unnamed(6),
          unnamed(7),
          { source: "slack", kind: "message", objectId: "m1", reason: "invalid_event" },
          { source: "slack", kind: "message", objectId: "m2", reason: "invalid_event" },
          { source: "slack", kind: "message", objectId: "m3", reason: "invalid_event" }
        ]
      }
    ])
  })

  test("the cursor moves past a line that is not an event, so the lines after it are read and it is reported once", async () => {
    const [first, second] = [message("a", 0), message("b", 1)]
    const connector = connectorOn(workspace({ "chat.jsonl": lines(first, "not an event", second, "nor is this", "nor this") }), 1)

    const batches = await collect(connector.sync("chat", null, OPEN, NEVER))

    expect(byLine(batches)).toEqual([
      { events: [first], cursor: { line: 1 }, failures: [], progress: { done: 1, total: 5 } },
      { events: [], cursor: { line: 2 }, failures: [unnamed(2)], progress: { done: 2, total: 5 } },
      { events: [second], cursor: { line: 3 }, failures: [], progress: { done: 3, total: 5 } },
      { events: [], cursor: { line: 4 }, failures: [unnamed(4)], progress: { done: 4, total: 5 } },
      { events: [], cursor: { line: 5 }, failures: [unnamed(5)], progress: { done: 5, total: 5 } }
    ])
    for (const [index, batch] of batches.entries()) {
      const rest = await collect(connector.sync("chat", batch.cursor, OPEN, NEVER))
      expect(rest, `resumed from the cursor of batch ${index}`).toEqual(batches.slice(index + 1))
    }
  })

  test("holds back the events later than the window's end: the cursor stops before the first, and a later run reads them", async () => {
    const events = messages(5)
    const text = lines(...events)
    const connector = connectorOn(workspace({ "chat.jsonl": text }), 2)

    const early = await collect(connector.sync("chat", null, { end: at(2) }, NEVER))

    expect(early).toEqual([
      { events: events.slice(0, 2), cursor: cursorAfter(text, 2), failures: [], progress: { done: 2, total: 5 } },
      { events: events.slice(2, 3), cursor: cursorAfter(text, 3), failures: [] }
    ])
    expect(await collect(connector.sync("chat", cursorAfter(text, 3), { end: at(2) }, NEVER))).toEqual([])
    expect(await collect(connector.sync("chat", cursorAfter(text, 3), { end: at(4) }, NEVER))).toEqual([
      { events: events.slice(3), cursor: cursorAfter(text, 5), failures: [], progress: { done: 5, total: 5 } }
    ])
  })

  test("an event a millisecond past the window's end is held back, and one at the end itself is not", async () => {
    const event = message("m0", 3)
    const connector = connectorOn(workspace({ "chat.jsonl": lines(event) }))

    expect(await collect(connector.sync("chat", null, { end: "2026-03-02T09:02:59.999Z" }, NEVER))).toEqual([])
    expect(byLine(await collect(connector.sync("chat", null, { end: "2026-03-02T09:03:00.000Z" }, NEVER)))).toEqual([
      { events: [event], cursor: { line: 1 }, failures: [] }
    ])
  })

  test("stops at the first event past the window, whatever follows it in the file", async () => {
    const [early, late, earlier] = [message("a", 1), message("b", 8), message("c", 0)]
    const text = lines("not an event", early, late, earlier, "nor is this")
    const connector = connectorOn(workspace({ "chat.jsonl": text }))

    expect(await collect(connector.sync("chat", null, { end: at(5) }, NEVER))).toEqual([
      { events: [early], cursor: cursorAfter(text, 2), failures: [unnamed(1)] }
    ])
    expect(await collect(connector.sync("chat", cursorAfter(text, 2), { end: at(8) }, NEVER))).toEqual([
      { events: [late, earlier], cursor: cursorAfter(text, 5), failures: [unnamed(5)] }
    ])
  })

  test("an empty file yields nothing", async () => {
    const connector = connectorOn(workspace({ "chat.jsonl": "", "blank.jsonl": "\n\n  \n\r\n" }))

    expect(await collect(connector.sync("chat", null, OPEN, NEVER))).toEqual([])
    expect(await collect(connector.sync("blank", null, OPEN, NEVER))).toEqual([])
  })

  test("skips blank lines, which still count as lines, and reads a file whose lines end as Windows ends them", async () => {
    const [first, second, third] = [message("a", 0), message("b", 1), message("c", 2)]
    const text = `\n${JSON.stringify(first)}\n\n   \n${JSON.stringify(second)}\r\n\r\n${JSON.stringify(third)}`
    const connector = connectorOn(workspace({ "chat.jsonl": text }), 2)

    expect(byLine(await collect(connector.sync("chat", null, OPEN, NEVER)))).toEqual([
      { events: [first, second], cursor: { line: 5 }, failures: [], progress: { done: 5, total: 7 } },
      { events: [third], cursor: { line: 7 }, failures: [] }
    ])
  })

  test.each([[{ line: -1, hash: "" }], [{ line: 1 }], [{ line: 1, hash: 7 }], [{}], [3], ["3"], [[3]]])(
    "reads a stream from its start for the cursor %j, which is not a count of lines with their hash",
    async (cursor) => {
      const connector = connectorOn(workspace({ "okapi-chat.jsonl": lines(message("m0", 0), message("m1", 1)) }))

      const fromStart = await collect(connector.sync("okapi-chat", null, OPEN, NEVER))

      expect(fromStart.flatMap((batch) => batch.events)).toHaveLength(2)
      expect(await collect(connector.sync("okapi-chat", cursor, OPEN, NEVER))).toEqual(fromStart)
    }
  )

  test("reads a stream from its start for a cursor that is no count of lines, though it holds the hash of the first line", async () => {
    const events = messages(3)
    const text = lines(...events)
    const connector = connectorOn(workspace({ "okapi-chat.jsonl": text }))
    const written = cursorAfter(text, 1)

    const fromStart = await collect(connector.sync("okapi-chat", null, OPEN, NEVER))
    const resumed = await collect(connector.sync("okapi-chat", written, OPEN, NEVER))

    // The hash is right: the cursor as the connector writes it resumes after its line, so only the rest of each of the others is wrong.
    expect(resumed.flatMap((batch) => batch.events)).toEqual(events.slice(1))
    for (const unread of [
      { ...written, line: 1.5 },
      { ...written, line: "1" },
      { ...written, page: 2 }
    ]) {
      expect(await collect(connector.sync("okapi-chat", unread, OPEN, NEVER)), JSON.stringify(unread)).toEqual(fromStart)
    }
  })

  test("a stream with no file fails as the file system does", async () => {
    const connector = connectorOn(workspace({ "chat.jsonl": lines(message("m0", 0)) }))

    await expect(collect(connector.sync("absent", null, OPEN, NEVER))).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("cannot be led out of its folder by a stream's name", async () => {
    const folder = workspace({ "chat.jsonl": lines(message("m0", 0)) })
    fs.writeFileSync(path.join(path.dirname(folder), "elsewhere.jsonl"), lines(message("m1", 1)))

    await expect(collect(connectorOn(folder).sync("../elsewhere", null, OPEN, NEVER))).rejects.toThrow(FileOutsideRootError)
  })
})
