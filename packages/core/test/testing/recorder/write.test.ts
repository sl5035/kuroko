import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { ZodError } from "zod"
import {
  loadRecordedSource,
  type RecordedExchange,
  type RecordedSourceFile,
  recordedSourcePath,
  shapeOf,
  shapeProblems
} from "../../../src/testing/index"
import { recordingFiles } from "../../../src/testing/recorder/scan"
import { shapePath } from "../../../src/testing/recorder/shape"
import { RecordingStoppedError } from "../../../src/testing/recorder/tape"
import { fileExchange, RECORDED, writeRecording } from "../../../src/testing/recorder/write"
import { ownTempHome } from "../../platform/support"

type FileExchange = NonNullable<RecordedSourceFile["exchanges"]>[number]

const API = "https://api.example.test"
const ME = `${API}/v1/me`
const VIEWER = '{"query":"query Viewer { viewer { id } }"}'
// Put together here, so that no file of the repository holds what a scan for secrets takes for a key.
const TOKEN = `ghp_${"Fixture0".repeat(5)}`
const NOT_WRITTEN = "the recording was not written: it holds a text shaped like a credential"
// The example's file as it lies on disk, taken at its word and given a recording's origin: what a recorder hands over to be written.
const WRITTEN = JSON.parse(fs.readFileSync(recordedSourcePath("example", "written"), "utf8")) as RecordedSourceFile
const FILE: RecordedSourceFile = { ...WRITTEN, origin: { how: "recorded", on: "2026-10-10" } }
const BOTH_FILES = ["example/recorded.json", "example/recorded.shape.json"]

/** An exchange as a tape holds it: a GET of the account, answered with a body, or with none. */
function answered(body?: string): RecordedExchange {
  return { request: { method: "GET", url: ME }, response: { status: 200, ...(body === undefined ? {} : { body }) } }
}

/** The example's recording with one exchange more, whose response is `said`. */
function saying(said: Pick<FileExchange["response"], "body" | "json">): RecordedSourceFile {
  const more: FileExchange = { request: { method: "GET", url: `${API}/v1/notes` }, response: { status: 200, ...said } }
  return { ...FILE, exchanges: [...(FILE.exchanges ?? []), more] }
}

describe("fileExchange", () => {
  test("writes a body as the JSON it is where writing that out again gives the same text", () => {
    expect(fileExchange(answered('{"a":1}'))).toStrictEqual({
      request: { method: "GET", url: ME },
      response: { status: 200, json: { a: 1 } }
    })
    expect(fileExchange(answered("[]")).response).toStrictEqual({ status: 200, json: [] })
    expect(fileExchange(answered("null")).response).toStrictEqual({ status: 200, json: null })
  })

  // The double matches a request's body to the letter, and a response is played back as it was said: neither may be laid out anew.
  test.each(['{ "a": 1 }', '{"n":1.0}', '{"b":1,"1":2}', '{"a":"\\u00e9"}', '{"id":12345678901234567890}', "not json"])(
    "keeps the body %s as its text, which writing its JSON out would not give back",
    (body) => {
      expect(fileExchange(answered(body)).response).toStrictEqual({ status: 200, body })
      expect(fileExchange({ request: { method: "POST", url: ME, body }, response: { status: 204 } }).request).toStrictEqual({
        method: "POST",
        url: ME,
        body
      })
    }
  )

  test("writes a request's body as it writes a response's", () => {
    const asked: RecordedExchange = {
      request: { method: "POST", url: `${API}/graphql`, body: VIEWER },
      response: { status: 200, body: "{}" }
    }

    expect(fileExchange(asked)).toStrictEqual({
      request: { method: "POST", url: `${API}/graphql`, json: { query: "query Viewer { viewer { id } }" } },
      response: { status: 200, json: {} }
    })
  })

  test("gives an exchange with no body neither member, and keeps a response's headers", () => {
    const unchanged: RecordedExchange = { request: { method: "GET", url: ME }, response: { status: 304, headers: { etag: '"v1"' } } }

    expect(fileExchange(answered())).toStrictEqual({ request: { method: "GET", url: ME }, response: { status: 200 } })
    expect(fileExchange(unchanged)).toStrictEqual({
      request: { method: "GET", url: ME },
      response: { status: 304, headers: { etag: '"v1"' } }
    })
  })

  // A second pass writes the first pass's exchanges again, read from its file: the file must come out as it was.
  test("writes an exchange that was read back from a file as that file held it", () => {
    const root = ownTempHome().home
    writeRecording(FILE, root)

    const read = loadRecordedSource("example", RECORDED, root)

    expect(read.exchanges?.map(fileExchange)).toEqual(FILE.exchanges)
    expect(read.listing?.exchanges?.map(fileExchange)).toEqual(FILE.listing?.exchanges)
  })
})

describe("writeRecording", () => {
  test("writes the file and its shape, and says where", () => {
    const root = ownTempHome().home

    const target = writeRecording(FILE, root)

    expect(target).toBe(path.join(root, "example", "recorded.json"))
    expect(fs.readFileSync(target, "utf8")).toBe(`${JSON.stringify(FILE, null, 2)}\n`)
    expect(fs.readFileSync(shapePath(target), "utf8")).toBe(`${JSON.stringify(shapeOf(FILE), null, 2)}\n`)
    expect(loadRecordedSource("example", RECORDED, root)).toEqual({ ...loadRecordedSource("example", "written"), origin: FILE.origin })
    expect(shapeProblems(root)).toEqual([])
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
  })

  test("files a recording under the source it says it is of, in a folder it makes however far down", () => {
    const root = path.join(ownTempHome().home, "out", "recordings")

    const target = writeRecording({ ...FILE, source: "other" }, root)

    expect(target).toBe(path.join(root, "other", "recorded.json"))
    expect(recordingFiles(root)).toEqual(["other/recorded.json", "other/recorded.shape.json"])
  })

  test("writes nothing of a file that holds what no recording may", () => {
    const root = ownTempHome().home

    expect(() => writeRecording(saying({ body: `the key is ${TOKEN}` }), root)).toThrow(new RecordingStoppedError(NOT_WRITTEN))
    expect(() => writeRecording(saying({ json: { note: `the key is ${TOKEN}` } }), root)).toThrow(new RecordingStoppedError(NOT_WRITTEN))
    expect(() => writeRecording(saying({ json: { note: `the key is ${TOKEN}`, header: "set-cookie" } }), root)).toThrow(
      new RecordingStoppedError(`${NOT_WRITTEN}, and it holds a set-cookie header`)
    )
    expect(recordingFiles(root)).toEqual([])
    expect(fs.existsSync(path.join(root, "example"))).toBe(false)
  })

  test("leaves what an earlier run wrote as it was when it writes nothing", () => {
    const root = ownTempHome().home
    const target = writeRecording(FILE, root)

    expect(() => writeRecording(saying({ body: `the key is ${TOKEN}` }), root)).toThrow(RecordingStoppedError)

    expect(fs.readFileSync(target, "utf8")).toBe(`${JSON.stringify(FILE, null, 2)}\n`)
    expect(shapeProblems(root)).toEqual([])
  })

  // A file of another format is a fault of the recorder and no stop of a recording: it is said first, and by the schema.
  test("writes nothing of a file that does not fit the format, whatever else it holds", () => {
    const root = ownTempHome().home
    const { config: _config, ...lacking } = FILE
    const { config: _leaking, ...both } = saying({ body: `the key is ${TOKEN}` })

    expect(() => writeRecording(lacking as RecordedSourceFile, root)).toThrow(ZodError)
    expect(() => writeRecording(both as RecordedSourceFile, root)).toThrow(ZodError)
    expect(recordingFiles(root)).toEqual([])
  })

  test("replaces what an earlier run wrote", () => {
    const root = ownTempHome().home
    const { listing: _listing, fetched: _fetched, ...firstPass } = FILE
    const target = writeRecording(firstPass, root)
    const shape = fs.readFileSync(shapePath(target), "utf8")

    expect(writeRecording(FILE, root)).toBe(target)

    expect(fs.readFileSync(target, "utf8")).toBe(`${JSON.stringify(FILE, null, 2)}\n`)
    expect(fs.readFileSync(shapePath(target), "utf8")).not.toBe(shape)
    expect(shapeProblems(root)).toEqual([])
    expect(recordingFiles(root)).toEqual(BOTH_FILES)
  })
})
