import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { QUERIES } from "../../../src/connectors/linear/queries"
import type { Http } from "../../../src/platform/http"
import {
  answerLinear,
  recordedSourceFileSchema,
  recordedSourcePath,
  UnrecordedRequestError,
  type LinearMoment,
  type RecordedSourceFile
} from "../../../src/testing/index"
import { outcomes, PASSED } from "../../testing/support"
import { subjectOn } from "./scripted"

// Writes fixtures/recordings/linear/written.json. No test runs it: after a change to a query's text or to the made-up workspace,
// run `pnpm exec tsx packages/core/test/connectors/linear/writeRecording.ts` from the repository's root.

type QueryName = keyof typeof QUERIES
/** One exchange as the file holds it. */
type Exchange = NonNullable<RecordedSourceFile["exchanges"]>[number]
/** A value of JSON, as the file holds a body. */
type Json = Exclude<Exchange["response"]["json"], undefined>
/** A request the connector made that nothing was staged for, with the stand-in's reply and the part of the file both belong in. */
interface Learnt {
  part: Part
  exchange: Exchange
}

/** The parts of the file that hold what the stand-in answered, in the file's order: the recording, and the sections of three checks. */
const PARTS = ["exchanges", "credential", "listing", "fetched"] as const
type Part = (typeof PARTS)[number]
const SOURCE = "linear"
const GRAPHQL = "https://api.linear.app/graphql"
// The two moments the shared suite reads at: after everything the workspace holds, and inside its last hour.
const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-10T09:04:00.000Z"
// The team the account reads, and the one it is offered and did not choose.
const ENG = id("0e1")
const OPS = id("0e2")
/** Three items a page, so that a stream of so small a workspace spans several batches and a listing several pages. */
const CONFIG = { containers: [ENG], since: "2026-10-01T00:00:00.000Z", options: { pageSize: 3 } }
// The made-up texts no log may hold: the workspace's own, that of the item and the page that do not fit, and the refusals'.
const IN_WORKSPACE = "wren-lattice"
const IN_MISFITS = "sorrel-anchor"
const IN_REFUSALS = "marrow-kestrel"
/**
 * What a first read at AT asks each page of a team's second slice with: from a minute before its first seven days end to five
 * seconds before AT. The three staged failures of a read meet the issues' and the comments' pages of it.
 */
const SECOND_SLICE = { team: ENG, from: "2026-10-07T23:59:00.000Z", to: "2026-10-10T09:59:55.000Z", first: 3 }
// A listing and a read by id are answered from the workspace as it is afterwards; every other query as a sync finds it.
const LISTINGS: ReadonlySet<QueryName> = new Set<QueryName>(["IssueIds", "CommentIds", "ProjectIds"])
const BY_ID: ReadonlySet<QueryName> = new Set<QueryName>(["IssuesByIds", "CommentsByIds", "ProjectsByIds", "UsersByIds"])

// What every request of the connector holds: a query's whole text, and its variables.
const SENT_SCHEMA = z.object({ query: z.string(), variables: z.record(z.string(), z.json()) })
// A page of a slice as Linear answers one, under the name of its list.
const PAGE_SCHEMA = z.object({
  data: z.record(z.string(), z.object({ nodes: z.array(z.record(z.string(), z.json())), pageInfo: z.json() }))
})

/**
 * Every version the workspace holds, written down from the workspace and not from what the connector makes of it: its four
 * people, its eight issues, the four comments that are no bot's and on no issue in the trash, and its two projects.
 */
const HOLDS = [
  version("linear:user:", "101", 1, "08:00"),
  version("linear:user:", "102", 1, "08:05"),
  version("linear:user:", "103", 2, "11:00"),
  version("linear:user:", "104", 1, "08:10"),
  version("issue:", "401", 2, "10:00"),
  version("issue:", "402", 6, "12:00"),
  version("issue:", "403", 8, "09:00"),
  version("issue:", "404", 9, "14:00"),
  // ENG-5 is in the trash: its one version is its deletion, which is named apart from the version it deletes.
  { ...version("issue:", "405", 9, "16:00"), sourceVersion: "2026-10-09T16:00:00.000Z+trashed" },
  version("issue:", "406", 10, "09:30"),
  version("issue:", "407", 9, "17:00"),
  version("issue:", "408", 10, "09:20"),
  version("comment:", "501", 2, "10:30"),
  version("comment:", "503", 8, "09:10"),
  version("comment:", "504", 9, "14:10"),
  version("comment:", "505", 10, "09:35"),
  version("project:", "301", 3, "09:00"),
  version("project:", "302", 9, "15:00")
]

/** What a person wrote of the workspace and staged for the suite's checks, with the exchanges that were learnt in their parts. */
function fileOf(learnt: readonly Learnt[]): RecordedSourceFile {
  const of = (part: Part): Exchange[] => learnt.filter((one) => one.part === part).map(({ exchange }) => exchange)
  return {
    source: SOURCE,
    origin: {
      how: "written",
      from: [
        "https://linear.app/developers/graphql",
        "https://linear.app/developers/pagination",
        "https://linear.app/developers/rate-limiting",
        "Linear's schema.graphql, @linear/sdk 104.1.0"
      ],
      read: "2026-12-06"
    },
    config: CONFIG,
    at: AT,
    during: DURING,
    exchanges: of("exchanges"),
    holds: HOLDS,
    // ENG-5 is in the trash when the first read meets it.
    deleted: [object("issue:", "405")],
    credential: {
      exchanges: of("credential"),
      identity: { ref: object("linear:user:", "101").objectId, name: "Ada Lindqvist" },
      containers: [ENG, OPS]
    },
    refused: { exchanges: [refused()] },
    rateLimited: { exchanges: [limited()], retryAt: "2026-10-10T10:01:00.000Z" },
    wrongItem: {
      exchanges: [wrongItem()],
      failures: [{ ...object("issue:", "403"), kind: "issue" }],
      unstored: [version("issue:", "403", 8, "09:00")]
    },
    wrongPage: { exchanges: [wrongPage()], unstored: [version("comment:", "505", 10, "09:35"), version("comment:", "504", 9, "14:10")] },
    planted: [IN_WORKSPACE, IN_MISFITS, IN_REFUSALS],
    listing: { exchanges: of("listing") },
    fetched: {
      exchanges: of("fetched"),
      // One of each kind that is still there, so that each of the four queries by id is sent.
      live: [
        version("issue:", "406", 10, "09:30"),
        version("comment:", "505", 10, "09:35"),
        version("project:", "301", 3, "09:00"),
        version("linear:user:", "103", 2, "11:00")
      ],
      // ENG-7 was put in the trash since.
      deleted: [object("issue:", "407")],
      // ENG-8 moved to the team that is not read, and one comment was deleted. ENG-8 last changed after the moment the suite
      // asks at: a removal timed by the connector's clock is stored behind that change.
      hidden: [object("issue:", "408"), object("comment:", "503")]
    }
  }
}

/** A key Linear refuses: a 401, told by the code and the type it was seen to answer a request with no key by. */
function refused(): Exchange {
  return {
    note: `A key Linear refuses. Both of its messages are written by hand, around the made-up text ${IN_REFUSALS}.`,
    request: requestOf(sent("Viewer", { after: null })),
    response: {
      status: 401,
      headers: { "content-type": "application/json" },
      json: refusal(
        "AUTHENTICATION_ERROR",
        "authentication error",
        "Authentication required, not authenticated",
        "You need to authenticate"
      )
    }
  }
}

/** The limit as Linear's page on rate limiting gives it: a 429, the code RATELIMITED and `retry-after` in seconds. */
function limited(): Exchange {
  const { request, response } = answered(sent("Issues", { ...SECOND_SLICE, after: null }), "before")
  return {
    note: `The limit meets the first page of the issues' second slice, after the first slice is stored. Both of its messages are written by hand, around ${IN_REFUSALS}.`,
    request,
    response: {
      status: 429,
      headers: { ...response.headers, "retry-after": "60", "x-ratelimit-requests-remaining": "0" },
      json: refusal("RATELIMITED", "ratelimited", "Rate limit exceeded", "Too many requests were made")
    }
  }
}

/** The second page of the issues' second slice as the workspace answers it, but that ENG-3 has a number where its key belongs. */
function wrongItem(): Exchange {
  const misfit = { identifier: 14, title: `Show the ${IN_MISFITS} number on the receipt` }
  return broken(
    `ENG-3 with a number where its key belongs and the made-up text ${IN_MISFITS} in its title: the last the feed brings of it.`,
    sent("Issues", { ...SECOND_SLICE, after: cursorOf("407") }),
    (nodes) => nodes.map((node) => (node.id === id("403") ? { ...node, ...misfit } : node))
  )
}

/** The first page of the comments' second slice as the workspace answers it, but that a text stands where its comments belong. */
function wrongPage(): Exchange {
  return broken(
    `The first page of the comments' second slice with the made-up text ${IN_MISFITS} where its comments belong.`,
    sent("Comments", { ...SECOND_SLICE, after: null }),
    () => IN_MISFITS
  )
}

/** An id of the made-up workspace, by the three digits that tell it from the others. */
function id(last: string): string {
  return `5b0e4d1c-0000-4000-8000-000000000${last}`
}

/** The cursor the stand-in gives a page whose last item has those digits. */
function cursorOf(last: string): string {
  return `cursor-of-${id(last)}`
}

/** An object of the workspace as the connector names it: the word of its kind, and Linear's id. */
function object(word: string, last: string): { source: string; objectId: string } {
  return { source: SOURCE, objectId: `${word}${id(last)}` }
}

/** A version of such an object, named by the day of October 2026 and the time it was last changed at. */
function version(word: string, last: string, day: number, time: string): { source: string; objectId: string; sourceVersion: string } {
  return { ...object(word, last), sourceVersion: `2026-10-${String(day).padStart(2, "0")}T${time}:00.000Z` }
}

/** The body of a request as the connector sends one. */
function sent(name: QueryName, variables: Record<string, unknown>): string {
  return JSON.stringify({ query: QUERIES[name].text, variables })
}

/** A request as the file holds one: its body as the JSON it is. */
function requestOf(body: string): Exchange["request"] {
  return { method: "POST", url: GRAPHQL, json: SENT_SCHEMA.parse(JSON.parse(body)) }
}

/** A request with what the stand-in answers it at a moment, as the file holds an exchange. */
function answered(body: string, moment: LinearMoment): Exchange {
  const { status, headers, body: reply } = answerLinear(body, moment)
  return { request: requestOf(body), response: { status, headers, json: z.json().parse(JSON.parse(reply)) } }
}

/** The body of a reply that refuses: one error, told by a code and a type, with the planted text in both of its messages. */
function refusal(code: string, type: string, message: string, shown: string): Json {
  const extensions = { code, type, userPresentableMessage: `${shown}, says ${IN_REFUSALS}.` }
  return { errors: [{ message: `${message}, says ${IN_REFUSALS}`, extensions }] }
}

/** A page of a slice as the stand-in answers its request, with what `change` makes of its items in their place. */
function broken(note: string, body: string, change: (nodes: Record<string, Json>[]) => Json): Exchange {
  const { request, response } = answered(body, "before")
  const lists = Object.entries(PAGE_SCHEMA.parse(response.json).data)
  const data = Object.fromEntries(lists.map(([field, { nodes, pageInfo }]) => [field, { nodes: change(nodes), pageInfo }]))
  return { note, request, response: { ...response, json: { data } } }
}

/** The part of the file that a request and its reply belong in, by the query the request holds. */
function partOf(body: string): Part {
  const { query } = SENT_SCHEMA.parse(JSON.parse(body))
  const name = Object.values(QUERIES).find(({ text }) => text === query)?.name
  if (name === undefined) throw new Error("the connector sent a text that is none of its queries")
  if (name === "Viewer") return "credential"
  if (LISTINGS.has(name)) return "listing"
  return BY_ID.has(name) ? "fetched" : "exchanges"
}

/**
 * An HTTP seam that answers from the stand-in whatever the double behind it holds no response for, and keeps each such request
 * once, with its reply. The double still sees every request, and answers the ones a check stages.
 */
function learning(http: Http, learnt: Map<string, Learnt>): Http {
  return {
    async fetch(input, init) {
      const request = new Request(input, init)
      try {
        return await http.fetch(request.clone(), init)
      } catch (err) {
        if (!(err instanceof UnrecordedRequestError)) throw err
        const body = await request.text()
        const part = partOf(body)
        const exchange = answered(body, part === "listing" || part === "fetched" ? "after" : "before")
        learnt.set(body, { part, exchange })
        const { status, headers, json } = exchange.response
        // Played as the double plays the file back: the body as `JSON.stringify` writes it.
        return new Response(JSON.stringify(json), { status, headers })
      }
    },
    // What the stand-in says of the budgets is not kept: nearly all of each is left, so no read is held back with it or without.
    rateLimit: (host, resource) => http.rateLimit(host, resource),
    limited: (response) => http.limited(response),
    serverTime: () => http.serverTime()
  }
}

const learnt = new Map<string, Learnt>()
// What a check says while the requests are learnt is not the file's verdict: the suite runs again below, on the file alone.
await outcomes(subjectOn(recordedSourceFileSchema.parse(fileOf([])), (http) => learning(http, learnt)))
const text = `${JSON.stringify(fileOf([...learnt.values()]), null, 2)}\n`
const ended = await outcomes(subjectOn(recordedSourceFileSchema.parse(JSON.parse(text))))
const failed = Object.entries(ended).filter(([, outcome]) => outcome !== PASSED)
if (failed.length > 0) {
  const said = failed.map(([name, outcome]) => `  ${name}: ${outcome}\n`).join("")
  process.stderr.write(
    `nothing is written: ${failed.length} of the shared suite's ${Object.keys(ended).length} checks fail on the file\n${said}`
  )
  process.exitCode = 1
} else {
  const file = recordedSourcePath(SOURCE, "written")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  const held = [...learnt.values()]
  const counted = PARTS.map((part) => `${held.filter((one) => one.part === part).length} in ${part}`).join(", ")
  process.stdout.write(`wrote ${file}: ${Buffer.byteLength(text)} bytes, ${counted}, and one in each of the four staged sections\n`)
}
