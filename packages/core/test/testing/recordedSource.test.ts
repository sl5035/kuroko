import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { createAllowList } from "../../src/platform/http"
import {
  createTestPlatform,
  type LoadedRecordedSource,
  loadRecordedSource,
  type RecordedSourceFile,
  recordedSourceFileSchema,
  recordedSourcePath
} from "../../src/testing/index"
import { ownTempHome } from "../platform/support"

type FileExchange = NonNullable<RecordedSourceFile["exchanges"]>[number]

const REPOSITORY = path.resolve(import.meta.dirname, "../../../..")
const HOST = "api.example.test"
const ME = `https://${HOST}/v1/me`
const PAGE = `https://${HOST}/v1/streams/chat/pages/0`
const GRAPHQL = `https://${HOST}/graphql`
const WRITTEN_DECLARES = "a written source that holds responses declares credential, refused, rateLimited, wrongItem, wrongPage, planted"
const RECORDED_DECLARES = "a recorded source that holds responses declares credential, planted"
const NO_DELETION = "names no deletion: a written source that holds responses names one in deleted or in fetched.deleted"
const NO_REMOVAL_BY_ID =
  "names no removal in fetched: a written source that declares fetched names one in fetched.deleted or in fetched.hidden"
const NO_REMOVAL =
  "names no removal: a recorded source that holds responses names one in deleted, missing, fetched.deleted or fetched.hidden"

const EDITED = { source: "example", objectId: "m1", sourceVersion: "2026-10-10T09:05:00.000Z" }

/** An exchange of a file: a GET of an address, with the status of its reply and, where the reply has one, its body as text. */
function get(url: string, status: number, body?: string): FileExchange {
  return { request: { method: "GET", url }, response: { status, body } }
}

/** A whole file, as one is written by hand from a source's reference: every section, and two exchanges of its own. */
const GOOD: RecordedSourceFile = {
  source: "example",
  origin: { how: "written", from: ["the example source's reference, its chapter on streams"], read: "2026-12-06" },
  config: { containers: ["chat"], since: null, options: {} },
  at: "2026-10-10T10:00:00.000Z",
  during: "2026-10-10T09:04:00.000Z",
  exchanges: [
    get(ME, 200, '{"id":"u1","name":"Maya Okafor"}'),
    {
      request: { method: "GET", url: PAGE },
      response: { status: 200, headers: { "content-type": "application/json" }, body: '{"items":[],"more":false}' }
    }
  ],
  holds: [{ source: "example", objectId: "m1", sourceVersion: "2026-10-10T09:00:00.000Z" }, EDITED],
  edited: [EDITED],
  deleted: [{ source: "example", objectId: "m2" }],
  missing: [{ source: "example", objectId: "m3" }],
  credential: { identity: { ref: "example:user:u1", name: "Maya Okafor" }, containers: ["chat"] },
  refused: { exchanges: [get(ME, 401)] },
  underPermitted: { exchanges: [get(ME, 403, '{"missing":["items:read"]}')], missing: ["items:read"] },
  rateLimited: {
    exchanges: [{ request: { method: "GET", url: PAGE }, response: { status: 429, headers: { "retry-after": "60" } } }],
    retryAt: "2026-10-10T10:01:00.000Z"
  },
  wrongItem: {
    exchanges: [get(PAGE, 200, '{"items":[{"id":"m1","changedAt":"okapi-harbor"}],"more":false}')],
    failures: [{ source: "example", kind: "message", objectId: "m1" }],
    unstored: [EDITED]
  },
  wrongPage: { exchanges: [get(PAGE, 200, '{"items":"okapi-harbor","more":false}')], unstored: [EDITED] },
  planted: ["okapi-harbor"],
  listing: { exchanges: [get(`https://${HOST}/v1/streams/chat/ids/0`, 200, '{"ids":[{"id":"m1","kind":"message"}],"more":false}')] },
  fetched: {
    exchanges: [get(`https://${HOST}/v1/items/m4`, 410), get(`https://${HOST}/v1/items/m5`, 404)],
    live: [EDITED],
    deleted: [{ source: "example", objectId: "m4" }],
    hidden: [{ source: "example", objectId: "m5" }]
  }
}

/**
 * Writes a file where a recorded source of those names is looked for, under a temporary folder of the current test's
 * own, and returns that folder. The place is spelt out here and not asked of the code that is tested.
 */
function filed(content: unknown, source = "example", name = "written"): string {
  const root = ownTempHome().home
  fs.mkdirSync(path.join(root, source), { recursive: true })
  fs.writeFileSync(path.join(root, source, `${name}.json`), typeof content === "string" ? content : JSON.stringify(content))
  return root
}

/** Loads what a test wrote as the file of a recorded source: of `example/written`, unless the test names another. */
function load(content: unknown, source = "example", name = "written"): LoadedRecordedSource {
  return loadRecordedSource(source, name, filed(content, source, name))
}

/** GOOD with one exchange in place of its two: a GET that is answered 200, with the parts a test gives in place of its own. */
function playing(parts: { note?: unknown; request?: unknown; response?: unknown }): unknown {
  return { ...GOOD, exchanges: [{ ...get(ME, 200), ...parts }] }
}

/** GOOD as a recording holds it: with the two sections a recording declares, and with the lists of removals a test gives it. */
function recordedWith(removals: object): object {
  const { source, config, at, during, exchanges, holds, credential } = GOOD
  const recorded = { source, origin: { how: "recorded", on: "2026-12-20" }, config, at, during, exchanges, holds, credential }
  return { ...recorded, planted: ["okapi-harbor"], ...removals }
}

/** What the call throws, or undefined when it returns. */
function refusalOf(call: () => unknown): unknown {
  try {
    call()
  } catch (err) {
    return err
  }
  return undefined
}

describe("loadRecordedSource", () => {
  test("loads a file that declares every section as it is written, and one that declares none", () => {
    const { source, origin, config, at, during, holds } = GOOD
    const bare = { source, origin, config, at, during, holds }

    expect(load(GOOD)).toEqual(GOOD)
    expect(load(bare)).toEqual(bare)
  })

  test("gives a body written as JSON back as the text JSON.stringify writes, and a body written as text as it is", () => {
    const { exchanges } = load({
      ...GOOD,
      exchanges: [
        {
          request: { method: "POST", url: GRAPHQL, json: { query: "{ viewer { id } }", variables: { first: 2 } } },
          response: { status: 200, json: { data: { viewer: { id: "u1" } } } }
        },
        { request: { method: "POST", url: GRAPHQL, body: "query=%7B+viewer+%7D" }, response: { status: 200, body: '{ "data": null }' } },
        // Any JSON value is a body, the one a careless reader would take for none included.
        { request: { method: "POST", url: GRAPHQL, json: null }, response: { status: 200, json: null } },
        get(ME, 200)
      ]
    })

    expect(exchanges).toEqual([
      {
        request: { method: "POST", url: GRAPHQL, body: '{"query":"{ viewer { id } }","variables":{"first":2}}' },
        response: { status: 200, body: '{"data":{"viewer":{"id":"u1"}}}' }
      },
      { request: { method: "POST", url: GRAPHQL, body: "query=%7B+viewer+%7D" }, response: { status: 200, body: '{ "data": null }' } },
      { request: { method: "POST", url: GRAPHQL, body: "null" }, response: { status: 200, body: "null" } },
      { request: { method: "GET", url: ME }, response: { status: 200 } }
    ])
  })

  test("drops the note of an exchange, which is there for whoever reads the file", () => {
    const exchange = get(ME, 200, "{}")

    expect(load({ ...GOOD, exchanges: [{ note: "the poll a minute later", ...exchange }] }).exchanges).toEqual([exchange])
  })

  test("a loaded file plays in the HTTP double", async () => {
    const { http } = createTestPlatform({ allowList: createAllowList([HOST]), recordings: load(GOOD).exchanges })

    const response = await http.fetch(PAGE)

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("application/json")
    expect(await response.json()).toEqual({ items: [], more: false })
  })

  test.each([204, 205, 304])(
    "a reply of status %i, which has no body, plays whether its file gives it an empty body or none",
    async (status) => {
      const kept = { status, headers: { etag: '"abc"' } }
      const { exchanges } = load({
        ...GOOD,
        exchanges: [
          { request: { method: "GET", url: ME }, response: { ...kept, body: "" } },
          { request: { method: "GET", url: ME }, response: kept }
        ]
      })
      const { http } = createTestPlatform({ allowList: createAllowList([HOST]), recordings: exchanges })

      expect(exchanges).toEqual([
        { request: { method: "GET", url: ME }, response: kept },
        { request: { method: "GET", url: ME }, response: kept }
      ])
      for (const response of [await http.fetch(ME), await http.fetch(ME)]) {
        expect([response.status, response.headers.get("etag"), await response.text()]).toEqual([status, '"abc"', ""])
      }
    }
  )

  test("keeps the source it is of, where its responses come from and what they were made with", () => {
    const config = { containers: ["chat", "tracker"], since: "2026-09-01T00:00:00.000Z", options: { pageSize: 2, labels: ["launch"] } }
    const recorded = { how: "recorded", on: "2026-12-20" }

    const written = load({ ...GOOD, config })

    expect([written.source, written.origin, written.config]).toEqual(["example", GOOD.origin, config])
    expect(load({ ...GOOD, origin: recorded }, "example", "recorded").origin).toEqual(recorded)
  })

  test.each<[what: string, file: unknown, fault: string]>([
    ["a member the format does not know", { ...GOOD, rateLimitted: {} }, "(root): unrecognized_keys"],
    ["no source", { ...GOOD, source: undefined }, "source: invalid_type"],
    ["a source named with a capital letter", { ...GOOD, source: "Example" }, "source: invalid_format"],
    [
      "an exchange with a member the format does not know",
      { ...GOOD, exchanges: [{ ...get(ME, 200), remark: "the poll a minute later" }] },
      "exchanges.0: unrecognized_keys"
    ],
    [
      "a request whose body is given both as text and as JSON",
      playing({ request: { method: "POST", url: GRAPHQL, body: "{}", json: {} } }),
      "exchanges.0.request: custom"
    ],
    [
      "a response whose body is given both as text and as JSON",
      playing({ response: { status: 200, body: "{}", json: {} } }),
      "exchanges.0.response: custom"
    ],
    ["a method in lower case", playing({ request: { method: "get", url: ME } }), "exchanges.0.request.method: invalid_format"],
    ["an address that is not whole", playing({ request: { method: "GET", url: "/v1/me" } }), "exchanges.0.request.url: invalid_format"],
    [
      "a request that has headers",
      playing({ request: { method: "GET", url: ME, headers: { authorization: "Bearer made-up-token" } } }),
      "exchanges.0.request: unrecognized_keys"
    ],
    [
      "a response with a member the format does not know",
      playing({ response: { status: 200, text: "{}" } }),
      "exchanges.0.response: unrecognized_keys"
    ],
    ["a status of 199", playing({ response: { status: 199 } }), "exchanges.0.response.status: too_small"],
    ["a status of 600", playing({ response: { status: 600 } }), "exchanges.0.response.status: too_big"],
    ["a status that is no whole number", playing({ response: { status: 200.5 } }), "exchanges.0.response.status: invalid_type"],
    ["no origin", { ...GOOD, origin: undefined }, "origin: invalid_type"],
    [
      "an origin that is written and has a day of recording",
      { ...GOOD, origin: { ...GOOD.origin, on: "2026-12-06" } },
      "origin: unrecognized_keys"
    ],
    [
      "an origin that is recorded and names what it was written from",
      { ...GOOD, origin: { how: "recorded", on: "2026-12-20", from: ["the example source's reference"] } },
      "origin: unrecognized_keys"
    ],
    [
      "an origin that is written and does not say from what",
      { ...GOOD, origin: { ...GOOD.origin, from: undefined } },
      "origin.from: invalid_type"
    ],
    ["an origin that is recorded and names no day", { ...GOOD, origin: { how: "recorded" } }, "origin.on: invalid_type"],
    ["an origin that names nothing it was written from", { ...GOOD, origin: { ...GOOD.origin, from: [] } }, "origin.from: too_small"],
    ["an origin written from a page with no name", { ...GOOD, origin: { ...GOOD.origin, from: [""] } }, "origin.from.0: too_small"],
    ["a day that is not written as YYYY-MM-DD", { ...GOOD, origin: { how: "recorded", on: "6 December" } }, "origin.on: invalid_format"],
    ["a moment where a day belongs", { ...GOOD, origin: { how: "recorded", on: "2026-12-20T10:00:00.000Z" } }, "origin.on: invalid_format"],
    [
      "a day its pages were read on that is not written as YYYY-MM-DD",
      { ...GOOD, origin: { ...GOOD.origin, read: "6 December" } },
      "origin.read: invalid_format"
    ],
    ["no day its pages were read on", { ...GOOD, origin: { ...GOOD.origin, read: undefined } }, "origin.read: invalid_type"],
    ["an end without its milliseconds", { ...GOOD, at: "2026-10-10T10:00:00Z" }, "at: invalid_format"],
    ["a moment inside the recording without its milliseconds", { ...GOOD, during: "2026-10-10T09:04:00Z" }, "during: invalid_format"],
    ["a planted text of three characters", { ...GOOD, planted: ["abc"] }, "planted.0: too_small"],
    ["a 304 with a body", playing({ response: { status: 304, body: "x" } }), "exchanges.0.response: custom"],
    ["a 204 with a body written as JSON", playing({ response: { status: 204, json: {} } }), "exchanges.0.response: custom"],
    ["a 205 with a body", playing({ response: { status: 205, body: "{}" } }), "exchanges.0.response: custom"],
    ["a note that says nothing", playing({ note: "" }), "exchanges.0.note: too_small"],
    ["no configuration", { ...GOOD, config: undefined }, "config: invalid_type"],
    ["a configuration with a member more", { ...GOOD, config: { ...GOOD.config, depth: 2 } }, "config: unrecognized_keys"],
    [
      "a configuration that starts on a day and not at a time",
      { ...GOOD, config: { ...GOOD.config, since: "2026-10-01" } },
      "config.since: invalid_format"
    ],
    ["a configuration whose options are a list", { ...GOOD, config: { ...GOOD.config, options: [] } }, "config.options: invalid_type"],
    [
      "a configuration that leaves out when it starts",
      { ...GOOD, config: { ...GOOD.config, since: undefined } },
      "config.since: invalid_type"
    ],
    [
      "a configuration that leaves out its options",
      { ...GOOD, config: { ...GOOD.config, options: undefined } },
      "config.options: invalid_type"
    ],
    [
      "a limit that names a time without its milliseconds",
      { ...GOOD, rateLimited: { ...GOOD.rateLimited, retryAt: "2026-10-10T10:01:00Z" } },
      "rateLimited.retryAt: invalid_format"
    ],
    ["a wrong item that names no failure", { ...GOOD, wrongItem: { ...GOOD.wrongItem, failures: [] } }, "wrongItem.failures: too_small"],
    ["a wrong page that names no version", { ...GOOD, wrongPage: { ...GOOD.wrongPage, unstored: [] } }, "wrongPage.unstored: too_small"],
    ["a deleted object that names a version", { ...GOOD, deleted: [EDITED] }, "deleted.0: unrecognized_keys"],
    ["an object of no source", { ...GOOD, deleted: [{ source: "", objectId: "m2" }] }, "deleted.0.source: too_small"],
    ["an object with no id", { ...GOOD, missing: [{ source: "example", objectId: "" }] }, "missing.0.objectId: too_small"],
    ["a version with no name", { ...GOOD, holds: [{ ...EDITED, sourceVersion: "" }] }, "holds.0.sourceVersion: too_small"],
    [
      "a failure of no kind",
      { ...GOOD, wrongItem: { ...GOOD.wrongItem, failures: [{ source: "example", kind: "", objectId: "m1" }] } },
      "wrongItem.failures.0.kind: too_small"
    ],
    ["a container with no id", { ...GOOD, config: { ...GOOD.config, containers: [""] } }, "config.containers.0: too_small"],
    [
      "a credential that acts as someone with a member the format does not know",
      { ...GOOD, credential: { ...GOOD.credential, identity: { ref: "example:user:u1", name: "Maya Okafor", role: "admin" } } },
      "credential.identity: unrecognized_keys"
    ],
    [
      "a credential that acts as someone with no ref",
      { ...GOOD, credential: { ...GOOD.credential, identity: { ref: "", name: "Maya Okafor" } } },
      "credential.identity.ref: too_small"
    ],
    [
      "a credential that acts as someone with no name",
      { ...GOOD, credential: { ...GOOD.credential, identity: { ref: "example:user:u1", name: "" } } },
      "credential.identity.name: too_small"
    ],
    [
      "a credential that offers a container with no id",
      { ...GOOD, credential: { ...GOOD.credential, containers: [""] } },
      "credential.containers.0: too_small"
    ],
    [
      "a missing permission with no name",
      { ...GOOD, underPermitted: { ...GOOD.underPermitted, missing: [""] } },
      "underPermitted.missing.0: too_small"
    ]
  ])("refuses a file with %s, naming where it breaks the format and never what it holds", (_what, file, fault) => {
    expect(() => load(file)).toThrow(new KurokoError(`the recorded source example/written does not fit the format: ${fault}`))
  })

  test("takes what lies just inside those limits: a status of 200 and of 599, a planted text of four characters, a note of one", () => {
    expect(load(playing({ response: { status: 200 } })).exchanges).toEqual([get(ME, 200)])
    expect(load(playing({ response: { status: 599 } })).exchanges).toEqual([get(ME, 599)])
    expect(load({ ...GOOD, planted: ["abcd"] }).planted).toEqual(["abcd"])
    expect(load(playing({ note: "x" })).exchanges).toEqual([get(ME, 200)])
  })

  test("takes a text of one character wherever it refuses an empty one", () => {
    const named = { source: "s", objectId: "o" }
    const terse = {
      ...GOOD,
      origin: { ...GOOD.origin, from: ["p"] },
      config: { ...GOOD.config, containers: ["c"] },
      holds: [{ ...named, sourceVersion: "v" }],
      deleted: [named],
      credential: { identity: { ref: "r", name: "n" }, containers: ["c"] },
      underPermitted: { ...GOOD.underPermitted, missing: ["m"] },
      wrongItem: { ...GOOD.wrongItem, failures: [{ ...named, kind: "k" }] }
    }

    expect(load(terse)).toEqual(terse)
  })

  // A section whose exchanges are misspelt would otherwise be played on the recording's own answers, and nothing would say so.
  test.each(["credential", "refused", "underPermitted", "rateLimited", "wrongItem", "wrongPage", "listing", "fetched"] as const)(
    "refuses a member the format does not know in the section %s",
    (section) => {
      expect(() => load({ ...GOOD, [section]: { ...GOOD[section], exchange: [] } })).toThrow(
        new KurokoError(`the recorded source example/written does not fit the format: ${section}: unrecognized_keys`)
      )
    }
  )

  test("takes a credential that acts as nobody, and a limit that names no time", () => {
    const nameless = { ...GOOD, credential: { identity: null, containers: [] }, rateLimited: { ...GOOD.rateLimited, retryAt: null } }

    expect(load(nameless)).toEqual(nameless)
  })

  test("refuses a file whose moment inside the recording is its end or later, and takes one 1 ms before the end", () => {
    const at = "2026-10-10T10:00:00.000Z"
    const refusal = new KurokoError("the recorded source example/written has its moment inside the recording at or after its end")

    expect(load({ ...GOOD, at, during: "2026-10-10T09:59:59.999Z" }).during).toBe("2026-10-10T09:59:59.999Z")
    expect(() => load({ ...GOOD, at, during: at })).toThrow(refusal)
    expect(() => load({ ...GOOD, at, during: "2026-10-10T10:00:00.001Z" })).toThrow(refusal)
  })

  test("refuses a file filed under another source's folder", () => {
    expect(() => load(GOOD, "linear")).toThrow(new KurokoError("the recorded source linear/written says it is of another source"))
  })

  test.each(["credential", "refused", "rateLimited", "wrongItem", "wrongPage", "planted"])(
    "refuses a written file that plays responses and leaves out %s",
    (section) => {
      expect(() => load({ ...GOOD, [section]: undefined })).toThrow(
        new KurokoError(`the recorded source example/written leaves out ${section}: ${WRITTEN_DECLARES}`)
      )
    }
  )

  test("refuses a written file that plays responses and plants no text, as it refuses one that leaves the list out", () => {
    expect(() => load({ ...GOOD, planted: [] })).toThrow(
      new KurokoError(`the recorded source example/written leaves out planted: ${WRITTEN_DECLARES}`)
    )
  })

  test.each(["underPermitted", "listing", "fetched"])("takes a written file that plays responses and leaves out %s", (section) => {
    expect(load({ ...GOOD, [section]: undefined })).toEqual({ ...GOOD, [section]: undefined })
  })

  test("asks no section of a file that plays no response, whether it has no list of exchanges or an empty one", () => {
    const { source, origin, config, at, during, holds } = GOOD

    expect(load({ source, origin, config, at, during, holds }).exchanges).toBeUndefined()
    expect(load({ source, origin, config, at, during, holds, exchanges: [] }).exchanges).toEqual([])
  })

  test("holds a recorded file that plays responses to less: what the source says of its credential, one planted text, one removal", () => {
    const { source, config, at, during, exchanges, holds, credential, missing } = GOOD
    const recorded = { source, origin: { how: "recorded", on: "2026-12-20" }, config, at, during, exchanges, holds }
    const planted = { ...recorded, credential, planted: ["okapi-harbor"] }
    const whole = { ...planted, missing }

    expect(() => load(recorded, "example", "recorded")).toThrow(
      new KurokoError(`the recorded source example/recorded leaves out credential: ${RECORDED_DECLARES}`)
    )
    expect(() => load({ ...recorded, credential }, "example", "recorded")).toThrow(
      new KurokoError(`the recorded source example/recorded leaves out planted: ${RECORDED_DECLARES}`)
    )
    expect(() => load(planted, "example", "recorded")).toThrow(new KurokoError(`the recorded source example/recorded ${NO_REMOVAL}`))
    expect(load(whole, "example", "recorded")).toEqual(whole)
  })

  // A file that names no removal would pass a connector that erases nothing: only a deletion takes content out of the log.
  test.each<[string, object]>([
    ["names an object out of sight alone, with no answers by id", { deleted: undefined, fetched: undefined }],
    ["has lists of deletions that are empty, and an object out of sight by id", { deleted: [], fetched: { ...GOOD.fetched, deleted: [] } }]
  ])("refuses a written file that plays responses and names no deletion: one that %s", (_which, lists) => {
    expect(() => load({ ...GOOD, ...lists })).toThrow(new KurokoError(`the recorded source example/written ${NO_DELETION}`))
  })

  test("takes a written file whose one deletion is told by the feed, and one whose deletion only asking by id shows", () => {
    const told = { ...GOOD, fetched: { ...GOOD.fetched, deleted: [] } }
    const asked = { ...GOOD, deleted: undefined, missing: undefined, fetched: { ...GOOD.fetched, hidden: [] } }

    expect(load(told)).toEqual(told)
    expect(load(asked)).toEqual(asked)
  })

  test("refuses a written file that says what asking by id shows and names nothing that is gone then, whatever its feed tells", () => {
    const stillThere = { ...GOOD, fetched: { ...GOOD.fetched, deleted: [], hidden: [] } }

    expect(() => load(stillThere)).toThrow(new KurokoError(`the recorded source example/written ${NO_REMOVAL_BY_ID}`))
  })

  const GONE = { source: "example", objectId: "m2" }
  test.each<[string, object]>([
    ["a deletion the feed tells", { deleted: [GONE] }],
    ["an object the feed shows going out of sight", { missing: [GONE] }],
    ["an object that asking by id shows deleted", { fetched: { live: [], deleted: [GONE], hidden: [] } }],
    ["an object that asking by id shows out of sight", { fetched: { live: [], deleted: [], hidden: [GONE] } }]
  ])("takes a recorded file that plays responses and names one removal alone: %s", (_which, removal) => {
    const one = recordedWith(removal)

    expect(load(one, "example", "recorded")).toEqual(one)
  })

  test("refuses a recorded file that plays responses and whose lists of removals are all there and empty", () => {
    const none = recordedWith({ deleted: [], missing: [], fetched: { live: [EDITED], deleted: [], hidden: [] } })

    expect(() => load(none, "example", "recorded")).toThrow(new KurokoError(`the recorded source example/recorded ${NO_REMOVAL}`))
  })

  test("refuses a file that breaks several rules for the first: its format, folder, moments and sections, then its removals", () => {
    const stillThere = { ...GOOD.fetched, deleted: [], hidden: [] }
    const broken = { ...GOOD, during: GOOD.at, credential: undefined, deleted: undefined, fetched: stillThere }

    expect(() => load({ ...broken, holds: undefined }, "linear")).toThrow(
      new KurokoError("the recorded source linear/written does not fit the format: holds: invalid_type")
    )
    expect(() => load(broken, "linear")).toThrow(new KurokoError("the recorded source linear/written says it is of another source"))
    expect(() => load(broken)).toThrow(
      new KurokoError("the recorded source example/written has its moment inside the recording at or after its end")
    )
    expect(() => load({ ...broken, during: GOOD.during })).toThrow(
      new KurokoError(`the recorded source example/written leaves out credential: ${WRITTEN_DECLARES}`)
    )
    const staged = { ...broken, during: GOOD.during, credential: GOOD.credential }
    expect(() => load(staged)).toThrow(new KurokoError(`the recorded source example/written ${NO_DELETION}`))
    expect(() => load({ ...staged, deleted: GOOD.deleted })).toThrow(
      new KurokoError(`the recorded source example/written ${NO_REMOVAL_BY_ID}`)
    )
  })

  test("says that a file is missing, and that one is no JSON, without quoting it", () => {
    const root = filed("{ okapi-harbor")

    const missing = refusalOf(() => loadRecordedSource("example", "absent", root))
    const noJson = refusalOf(() => loadRecordedSource("example", "written", root))

    expect(missing).toEqual(new KurokoError("the recorded source example/absent cannot be read: its file cannot be opened"))
    expect(noJson).toEqual(new KurokoError("the recorded source example/written cannot be read: it is not JSON"))
    // The parser's own error quotes the file, so it does not travel with the loader's either.
    expect(noJson).not.toHaveProperty("cause")
  })
})

describe("recordedSourcePath", () => {
  test("finds a file under the repository's own folder when no root is given, and under the root when one is", () => {
    expect(recordedSourcePath("example", "written")).toBe(path.join(REPOSITORY, "fixtures", "recordings", "example", "written.json"))
    expect(recordedSourcePath("linear", "recorded-2", "/elsewhere/recordings")).toBe("/elsewhere/recordings/linear/recorded-2.json")
  })

  test.each([
    ["Example", "written"],
    ["example", "../written"],
    ["example", "wri tten"],
    ["", "written"],
    ["example", "written.json"],
    ["example", "-written"],
    ["example", "2026-12-20"]
  ])("refuses the source %j with the name %j, and the loader does so before it opens anything", (source, name) => {
    const refusal = new KurokoError("a recorded source is named in lower-case letters, digits and hyphens, and begins with a letter")
    // The file such names lead to is there and is good, so nothing but the names keeps the loader from it.
    const root = filed(GOOD, source, name)

    expect(() => recordedSourcePath(source, name, root)).toThrow(refusal)
    expect(() => loadRecordedSource(source, name, root)).toThrow(refusal)
  })
})

describe("recordedSourceFileSchema", () => {
  test("takes a file as a recorder builds it, which loads once it is written where the path says", () => {
    const file: RecordedSourceFile = {
      source: "example",
      origin: { how: "recorded", on: "2026-12-20" },
      config: { containers: ["chat"], since: null, options: { pageSize: 50 } },
      at: "2026-10-10T10:00:00.000Z",
      during: "2026-10-10T09:04:00.000Z",
      exchanges: [{ request: { method: "GET", url: ME }, response: { status: 200, json: { id: "u1", name: "Maya Okafor" } } }],
      holds: [EDITED],
      deleted: [{ source: "example", objectId: "m2" }],
      credential: { identity: { ref: "example:user:u1", name: "Maya Okafor" }, containers: ["chat"] },
      planted: ["okapi-harbor"]
    }
    const root = ownTempHome().home
    const target = recordedSourcePath("example", "recorded", root)

    const checked = recordedSourceFileSchema.parse(file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, JSON.stringify(file, null, 2))

    expect(loadRecordedSource("example", "recorded", root)).toEqual(checked)
  })
})
