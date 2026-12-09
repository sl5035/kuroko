import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { loadRecordedSource, type RecordedExchange, type RecordedSourceFile, recordedSourcePath } from "../../../src/testing/index"
import {
  operationOf,
  readShape,
  type RecordedShape,
  shapeDifferences,
  shapeOf,
  shapePath,
  shapeProblems
} from "../../../src/testing/recorder/shape"
import { ownTempHome } from "../../platform/support"

type FileExchange = NonNullable<RecordedSourceFile["exchanges"]>[number]

const API = "https://api.example.test"
const ME = "GET /v1/me 200"
// Spelt out here, and not asked of the code that is tested.
const SECTIONS = ["credential", "refused", "underPermitted", "rateLimited", "wrongItem", "wrongPage", "listing", "fetched"]
// The example's file as it lies on disk, taken at its word: the loader's own tests hold it to the format.
const WRITTEN = JSON.parse(fs.readFileSync(recordedSourcePath("example", "written"), "utf8")) as RecordedSourceFile
const RECORDED: RecordedSourceFile = { ...WRITTEN, origin: { how: "recorded", on: "2026-10-10" } }
const NO_SHAPE = "example/recorded.json has no shape beside it"
const NOT_ITS_SHAPE = "example/recorded.shape.json is not the shape of example/recorded.json"

/** An exchange of a file: a GET of a path, with the status of its reply and, where the reply has one, its body as text. */
function get(pathAndQuery: string, status = 200, body?: string): FileExchange {
  return { request: { method: "GET", url: `${API}${pathAndQuery}` }, response: { status, body } }
}

/** An exchange of a file: a POST to the address a source's reads are posted to, with its body as text or as JSON. */
function post(sent: Pick<FileExchange["request"], "body" | "json">): FileExchange {
  return { request: { method: "POST", url: `${API}/graphql`, ...sent }, response: { status: 200 } }
}

/** The kinds of request a shape of those exchanges holds, in the shape's own order. */
function kinds(...exchanges: FileExchange[]): string[] {
  return Object.keys(shapeOf({ exchanges }))
}

/** The paths that replies with those bodies show together, each of them a reply to a request of the one kind. */
function pathsOf(...bodies: string[]): RecordedShape[string] {
  return shapeOf({ exchanges: bodies.map((body) => get("/v1/me", 200, body)) })[ME] ?? {}
}

/** Whether a member of a file holds exchanges, as the file itself and each of its sections may. */
function holdsExchanges(member: unknown): member is { exchanges: FileExchange[] } {
  return typeof member === "object" && member !== null && "exchanges" in member
}

/** Writes a file under a folder, by its path from there, with the folders on the way to it: a text as it is, anything else as JSON. */
function filed(root: string, file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), typeof content === "string" ? content : JSON.stringify(content))
}

/** A shape with one path of one kind of request left out. */
function lacking(shape: RecordedShape, kind: string, lacked: string): RecordedShape {
  return { ...shape, [kind]: Object.fromEntries(Object.entries(shape[kind] ?? {}).filter(([at]) => at !== lacked)) }
}

describe("shapeOf", () => {
  test("names a kind of request by its method, its path with every part that holds a digit as #, and its status", () => {
    expect(kinds(get("/v1/streams/chat/pages/0"))).toEqual(["GET /v1/streams/chat/pages/# 200"])
    expect(kinds(get("/v1/items/m4", 410))).toEqual(["GET /v1/items/# 410"])
    expect(kinds(get("/v1/me"))).toEqual(["GET /v1/me 200"])
    expect(kinds(get("/repositories/7001/issues/12"))).toEqual(["GET /repositories/#/issues/# 200"])
  })

  // A path names a kind of request and not a place: a word that holds a digit is written as an id is.
  test("keeps a part that is v and digits alone, and no other part that holds a digit", () => {
    expect(kinds(get("/v10/items/issue-1"))).toEqual(["GET /v10/items/# 200"])
    expect(kinds(get("/v2beta/oauth2/1v"))).toEqual(["GET /#/#/# 200"])
  })

  test("leaves what an address asks for behind its path out of the kind", () => {
    expect(kinds(get("/repositories/7001/issues?state=all&page=2"))).toEqual(["GET /repositories/#/issues 200"])
  })

  test("tells one GraphQL read from another by the word after query", () => {
    const issues = "query Issues($team: ID!) { issues { nodes { id } } }"
    const viewer = "query Viewer { viewer { id } }"

    expect(kinds(post({ body: JSON.stringify({ query: issues, variables: {} }) }))).toEqual(["POST /graphql Issues 200"])
    expect(kinds(post({ json: { query: issues, variables: {} } }))).toEqual(["POST /graphql Issues 200"])
    expect(kinds(post({ json: { query: viewer } }), post({ json: { query: issues } }))).toEqual([
      "POST /graphql Issues 200",
      "POST /graphql Viewer 200"
    ])
    expect(kinds(post({ body: issues }))).toEqual(["POST /graphql 200"])
    expect(kinds(post({ json: { query: "{ viewer { id } }" } }))).toEqual(["POST /graphql 200"])
  })

  test("walks every path of a response with the types seen there", () => {
    const page = '{"items":[{"id":"m1","n":1,"gone":null},{"id":"m2","n":1.5,"tags":["a"]}],"more":false}'

    expect(Object.entries(pathsOf(page))).toEqual([
      ["$", ["object"]],
      ["$.items", ["array"]],
      ["$.items[]", ["object"]],
      ["$.items[].gone", ["null"]],
      ["$.items[].id", ["string"]],
      ["$.items[].n", ["number"]],
      ["$.items[].tags", ["array"]],
      ["$.items[].tags[]", ["string"]],
      ["$.more", ["boolean"]]
    ])
  })

  test("joins the types two responses of one kind show at a path, sorted", () => {
    expect(pathsOf('{"name":"Robin Example"}', '{"name":null}')).toEqual({ $: ["object"], "$.name": ["null", "string"] })
  })

  test("gives an array with no item its own path, and none for its items", () => {
    expect(pathsOf('{"items":[]}')).toEqual({ $: ["object"], "$.items": ["array"] })
  })

  test("writes a key that is no plain name as ?", () => {
    const longest = "k".repeat(64)

    expect(pathsOf('{"reactions":{"+1":1,"total_count":1}}')).toEqual({
      $: ["object"],
      "$.reactions": ["object"],
      "$.reactions.?": ["number"],
      "$.reactions.total_count": ["number"]
    })
    expect(pathsOf(JSON.stringify({ [longest]: 1, [`${longest}k`]: "" }))).toEqual({
      $: ["object"],
      [`$.${longest}`]: ["number"],
      "$.?": ["string"]
    })
  })

  // A source that uses a text as a key, as for a label, would otherwise put that text into the shape.
  test("writes every key that is no plain name as the one ?, whatever it holds, with their types joined", () => {
    expect(pathsOf('{"labels":{"needs review":true,"p-1":"high","9lives":null,"":7,"a.b":[]}}')).toEqual({
      $: ["object"],
      "$.labels": ["object"],
      "$.labels.?": ["array", "boolean", "null", "number", "string"]
    })
  })

  test("reads the exchanges of every section, and gives a response with no body its kind alone", () => {
    const file = {
      exchanges: [get("/v1/streams/chat/pages/0", 200, '{"items":[],"more":false}')],
      credential: { exchanges: [get("/v1/me", 200, '{"id":"u1"}')] },
      listing: { exchanges: [get("/v1/streams/chat/ids/0", 200, '{"ids":[]}')] },
      fetched: { exchanges: [get("/v1/items/m4", 410)] }
    }

    expect(shapeOf(file)).toEqual({
      "GET /v1/items/# 410": {},
      "GET /v1/me 200": { $: ["object"], "$.id": ["string"] },
      "GET /v1/streams/chat/ids/# 200": { $: ["object"], "$.ids": ["array"] },
      "GET /v1/streams/chat/pages/# 200": { $: ["object"], "$.items": ["array"], "$.more": ["boolean"] }
    })
  })

  test("reads the exchanges of each of a file's eight sections, and gives the kinds sorted", () => {
    const staged = Object.fromEntries(SECTIONS.map((section) => [section, { exchanges: [get(`/${section}`)] }]))

    expect(Object.keys(shapeOf({ exchanges: [get("/feed")], ...staged }))).toEqual([
      "GET /credential 200",
      "GET /feed 200",
      "GET /fetched 200",
      "GET /listing 200",
      "GET /rateLimited 200",
      "GET /refused 200",
      "GET /underPermitted 200",
      "GET /wrongItem 200",
      "GET /wrongPage 200"
    ])
  })

  // The example's file declares every section the format has: one that the shape did not read would be missed here.
  test("reads every member of the example's file that holds exchanges", () => {
    const everywhere = [WRITTEN, ...Object.values(WRITTEN)].filter(holdsExchanges).flatMap(({ exchanges }) => exchanges)

    expect(everywhere.length).toBeGreaterThan(WRITTEN.exchanges?.length ?? 0)
    expect(shapeOf(WRITTEN)).toEqual(shapeOf({ exchanges: everywhere }))
  })

  test("gives a response whose body is no JSON its kind alone", () => {
    expect(shapeOf({ exchanges: [get("/v1/export", 200, "id,title\n1,Rotate the signing keys")] })).toEqual({ "GET /v1/export 200": {} })
  })

  // Any JSON value is a body, the one a careless reader would take for none included.
  test("reads a body given as JSON as it reads the text of it, the JSON null too", () => {
    const given = (json: FileExchange["response"]["json"]): RecordedShape =>
      shapeOf({ exchanges: [{ request: { method: "GET", url: `${API}/v1/me` }, response: { status: 200, json } }] })

    expect(given({ id: "u1", tags: [] })).toEqual({ [ME]: pathsOf('{"id":"u1","tags":[]}') })
    expect(given({ id: "u1", tags: [] })).toEqual({ [ME]: { $: ["object"], "$.id": ["string"], "$.tags": ["array"] } })
    expect(given(null)).toEqual({ [ME]: { $: ["null"] } })
    expect(given(false)).toEqual({ [ME]: { $: ["boolean"] } })
    expect(pathsOf("null")).toEqual({ $: ["null"] })
  })

  test("gives the example's file one shape, as it lies on disk and as it is loaded", () => {
    const loaded = shapeOf(loadRecordedSource("example", "written"))

    expect(shapeOf(WRITTEN)).toEqual(loaded)
    expect(JSON.stringify(shapeOf(WRITTEN))).toBe(JSON.stringify(loaded))
    expect(Object.keys(loaded)).toContain("GET /v1/items/# 410")
  })

  test("reads a list of exchanges as a tape holds them, which nobody but the tape may change", () => {
    const taped: readonly RecordedExchange[] = [
      { request: { method: "GET", url: `${API}/v1/me` }, response: { status: 200, headers: { etag: '"v1"' }, body: '{"id":"u1"}' } },
      { request: { method: "GET", url: `${API}/v1/me` }, response: { status: 304, headers: { etag: '"v1"' } } }
    ]

    expect(shapeOf({ exchanges: taped })).toEqual({ [ME]: { $: ["object"], "$.id": ["string"] }, "GET /v1/me 304": {} })
  })
})

describe("operationOf", () => {
  test("gives the word after query where a body is a JSON object whose query begins so, and nothing for any other body", () => {
    const named = (query: unknown): string | undefined => operationOf({ body: JSON.stringify({ query }) })

    expect(named("query Issues($team: ID!) { issues { nodes { id } } }")).toBe("Issues")
    expect(named("\n  query Viewer {\n    viewer { id }\n  }")).toBe("Viewer")
    expect(operationOf({ json: { query: "query Teams { teams { nodes { id } } }" } })).toBe("Teams")
    expect(named("{ viewer { id } }")).toBeUndefined()
    expect(named("query { viewer { id } }")).toBeUndefined()
    expect(named("query($id: ID!) { issue(id: $id) { id } }")).toBeUndefined()
    expect(named("queryIssues { issues { nodes { id } } }")).toBeUndefined()
    expect(named("fragment Fields on Issue { id } query Issues { issues { nodes { ...Fields } } }")).toBeUndefined()
    expect(named(7)).toBeUndefined()
    expect(operationOf({ body: '[{"query":"query Issues { issues { nodes { id } } }"}]' })).toBeUndefined()
    expect(operationOf({ body: "query Issues { issues { nodes { id } } }" })).toBeUndefined()
    expect(operationOf({})).toBeUndefined()
  })
})

describe("shapeDifferences", () => {
  test("says what is gone, of another type and new, among the kinds both hold", () => {
    const known = { A: { "$.a": ["string"], "$.b": ["number"] }, C: { $: ["object"] } }
    const seen = { A: { "$.a": ["null", "string"], "$.c": ["boolean"] }, B: { $: ["object"] } }

    expect(shapeDifferences(known, seen)).toEqual({ gone: ["A $.b"], retyped: ["A $.a string -> null|string"], added: ["A $.c"] })
  })

  test("a type that was known among more is no change", () => {
    const known = { A: { "$.a": ["null", "string"] } }
    const seen = { A: { "$.a": ["string"] } }

    expect(shapeDifferences(known, seen)).toEqual({ gone: [], retyped: [], added: [] })
  })

  test("says every difference of every kind both hold, kind by kind", () => {
    const known = { A: { $: ["object"], "$.a": ["string"] }, B: { $: ["array"], "$[]": ["null", "number"] } }
    const seen = { A: { $: ["array"], "$[]": ["string"] }, B: { $: ["array", "null"], "$[]": ["null", "number", "string"] } }

    expect(shapeDifferences(known, seen)).toEqual({
      gone: ["A $.a"],
      retyped: ["A $ object -> array", "B $ array -> array|null", "B $[] null|number -> null|number|string"],
      added: ["A $[]"]
    })
  })
})

describe("readShape", () => {
  test("keeps a shape beside its file", () => {
    const root = ownTempHome().home
    const file = recordedSourcePath("example", "recorded", root)
    const shape = { [ME]: { $: ["object"], "$.id": ["string"] } }

    expect(shapePath(file)).toBe(path.join(root, "example", "recorded.shape.json"))
    expect(readShape(file)).toBeUndefined()

    filed(root, "example/recorded.shape.json", shape)

    expect(readShape(file)).toEqual(shape)
  })

  test("reads nothing from a shape that is no shape, and nothing from one that is no JSON", () => {
    const root = ownTempHome().home
    const file = recordedSourcePath("example", "recorded", root)

    filed(root, "example/recorded.shape.json", { [ME]: { $: "object" } })
    expect(readShape(file)).toBeUndefined()

    filed(root, "example/recorded.shape.json", `{"${ME}":`)
    expect(readShape(file)).toBeUndefined()
  })
})

describe("shapeProblems", () => {
  test("a recorded file with no shape beside it is a problem", () => {
    const root = ownTempHome().home
    filed(root, "example/recorded.json", RECORDED)

    expect(shapeProblems(root)).toEqual([NO_SHAPE])
  })

  test("a recorded file with its own shape beside it is none", () => {
    const root = ownTempHome().home
    filed(root, "example/recorded.json", RECORDED)
    filed(root, "example/recorded.shape.json", shapeOf(RECORDED))

    expect(shapeProblems(root)).toEqual([])
  })

  test("a shape that lacks one path of its file is not the file's", () => {
    const root = ownTempHome().home
    filed(root, "example/recorded.json", RECORDED)
    filed(root, "example/recorded.shape.json", lacking(shapeOf(RECORDED), ME, "$.name"))

    expect(shapeProblems(root)).toEqual([NOT_ITS_SHAPE])
  })

  test("a shape alone is the shape of no file", () => {
    const root = ownTempHome().home
    filed(root, "example/recorded.shape.json", shapeOf(RECORDED))

    expect(shapeProblems(root)).toEqual(["example/recorded.shape.json is the shape of no file"])
  })

  test("a file written by hand needs no shape", () => {
    const root = ownTempHome().home
    filed(root, "example/written.json", WRITTEN)

    expect(shapeProblems(root)).toEqual([])
  })

  test("a file written by hand is held to the shape it has all the same", () => {
    const root = ownTempHome().home
    filed(root, "example/written.json", WRITTEN)
    filed(root, "example/written.shape.json", lacking(shapeOf(WRITTEN), ME, "$.name"))

    expect(shapeProblems(root)).toEqual(["example/written.shape.json is not the shape of example/written.json"])

    filed(root, "example/written.shape.json", shapeOf(WRITTEN))

    expect(shapeProblems(root)).toEqual([])
  })

  test("a shape that adds a path, names another type or cannot be read as a shape is not its file's either", () => {
    const root = ownTempHome().home
    const shape = shapeOf(RECORDED)
    filed(root, "example/recorded.json", RECORDED)

    filed(root, "example/recorded.shape.json", { ...shape, [ME]: { ...shape[ME], "$.email": ["string"] } })
    expect(shapeProblems(root)).toEqual([NOT_ITS_SHAPE])

    filed(root, "example/recorded.shape.json", { ...shape, [ME]: { ...shape[ME], "$.name": ["null", "string"] } })
    expect(shapeProblems(root)).toEqual([NOT_ITS_SHAPE])

    filed(root, "example/recorded.shape.json", "not a shape")
    expect(shapeProblems(root)).toEqual([NOT_ITS_SHAPE])
  })

  // A shape is written sorted, so that the next recording's differs from it only where the source's answers do.
  test("a shape whose kinds come in another order than its file gives them is not its file's", () => {
    const root = ownTempHome().home
    filed(root, "example/recorded.json", RECORDED)
    filed(root, "example/recorded.shape.json", Object.fromEntries(Object.entries(shapeOf(RECORDED)).reverse()))

    expect(shapeProblems(root)).toEqual([NOT_ITS_SHAPE])
  })

  // What does not fit is for the test that loads it to say: here it has no shape to be held to, and is no reason to fail.
  test("passes over a file that does not fit the format, one that is no JSON and one that is no .json", () => {
    const root = ownTempHome().home
    filed(root, "example/recorded.json", { ...RECORDED, config: undefined })
    filed(root, "example/broken.json", '{"source":')
    filed(root, "example/notes.txt", JSON.stringify(RECORDED))

    expect(shapeProblems(root)).toEqual([])
  })

  test("names every problem under the folder, in the order of the files", () => {
    const root = ownTempHome().home
    filed(root, "example/recorded.json", RECORDED)
    filed(root, "example/older/recorded.json", RECORDED)
    filed(root, "example/older/recorded.shape.json", lacking(shapeOf(RECORDED), ME, "$.name"))
    filed(root, "other/recorded.shape.json", shapeOf(RECORDED))

    expect(shapeProblems(root)).toEqual([
      "example/older/recorded.shape.json is not the shape of example/older/recorded.json",
      NO_SHAPE,
      "other/recorded.shape.json is the shape of no file"
    ])
  })

  test("a folder that is not there has no problem", () => {
    expect(shapeProblems(path.join(ownTempHome().home, "absent"))).toEqual([])
  })
})
