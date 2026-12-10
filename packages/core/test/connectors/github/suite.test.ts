import { describe, expect, test } from "vitest"
import { z } from "zod"
import { issueCommentSchema, issueSchema, messageSchema, repositorySchema } from "../../../src/connectors/github/schemas"
import { CONNECTORS, createConnector } from "../../../src/connectors/registry"
import { connectorSuite, loadRecordedSource, type ConnectorSubject, type RecordedExchange } from "../../../src/testing/index"
import { TOKEN } from "./scripted"

/** The made-up text the written file plants in what people wrote at GitHub, and the one it plants in what GitHub itself says. */
const WRITTEN = "okapi-harbor"
const SAID = "quince-lantern"

/** GitHub's connector on one of its recorded sources, as the shared suite takes a connector: built by the registry, as a core builds it. */
function subjectOn(name: string): ConnectorSubject {
  const recorded = loadRecordedSource("github", name)
  return {
    build: ({ files, http, sockets, workers, clock, logger }) =>
      createConnector(CONNECTORS, "github", {
        // What the file's responses were made with: its containers are the file's own.
        config: recorded.config,
        files,
        http,
        sockets,
        workers,
        clock,
        logger,
        secret: () => Promise.resolve(TOKEN)
      }),
    hosts: [...CONNECTORS.github.hosts],
    // Handed over so that the suite allows the host as a core does: with no profile, GitHub's limit would name no time.
    rateProfile: CONNECTORS.github.rateProfile,
    recorded
  }
}

/** The rows of every reply to a list asked for at `path`, each read by the schema the connector reads it by. */
function rowsOf<T>(exchanges: RecordedExchange[], path: string, schema: z.ZodType<T>): T[] {
  return exchanges
    .filter(({ request }) => new URL(request.url).pathname === path)
    .flatMap(({ response }) => z.array(schema).parse(JSON.parse(response.body ?? "null")))
}

describe("the github connector, on responses written from its reference", () => {
  const subject = subjectOn("written")
  const { recorded } = subject
  connectorSuite(test, subject)

  // The suite finds only what a file plants, and a log written in a hurry holds a name, a title or the first words of a text.
  test("its file plants a text in a title, in a name and at the beginning of a text, beside the middle of one", () => {
    const { exchanges = [], planted } = recorded
    const issues = rowsOf(exchanges, "/repositories/7001/issues", issueSchema)
    const comments = rowsOf(exchanges, "/repositories/7001/issues/comments", issueCommentSchema)
    const repositories = rowsOf(exchanges, "/user/repos", repositorySchema)
    // A log is searched for a planted text whatever its case, so one that opens a sentence has its capital.
    const titles = issues.map(({ title }) => title.toLowerCase())
    const names = repositories.map(({ full_name: name }) => name.toLowerCase())
    const texts = [...issues, ...comments].map(({ body }) => (body ?? "").toLowerCase())

    expect(planted).toContain(WRITTEN)
    expect(titles.some((title) => title.includes(WRITTEN))).toBe(true)
    expect(names.some((name) => name.includes(WRITTEN))).toBe(true)
    expect(texts.some((text) => text.startsWith(WRITTEN))).toBe(true)
    expect(texts.some((text) => text.indexOf(WRITTEN) > 0 && !text.endsWith(WRITTEN))).toBe(true)
  })

  // What a source says as it turns a connector away is what a careless one logs first.
  test("its file plants a text in what GitHub says as it refuses a token, finds one short of a permission and limits a read", () => {
    const { refused, underPermitted, rateLimited, planted } = recorded
    const replies = [refused, underPermitted, rateLimited].flatMap((staged) => staged?.exchanges ?? []).map(({ response }) => response)

    expect(planted).toContain(SAID)
    expect(replies.map(({ status }) => status)).toEqual([401, 403, 403])
    for (const { body } of replies) expect(messageSchema.parse(JSON.parse(body ?? "null")).message).toContain(SAID)
  })

  // The suite asks by id on a clock that stands at that moment: only for such an object does a reading timed by that clock fail.
  test("its file says of objects that changed after its moment inside the recording that they are gone by id", () => {
    const { during, holds, fetched } = recorded
    const gone = [...(fetched?.deleted ?? []), ...(fetched?.hidden ?? [])].map(({ objectId }) => objectId)
    // A version of this connector is named by its time, in the form the file's moments have: the two compare as texts.
    const changedLater = holds.filter(({ objectId, sourceVersion }) => gone.includes(objectId) && sourceVersion > during)

    expect(changedLater.map(({ objectId }) => objectId)).toEqual(["7001#5", "7001#6", "comment:9003"])
  })
})
