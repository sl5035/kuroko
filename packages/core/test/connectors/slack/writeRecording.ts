import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import type { Http } from "../../../src/platform/http"
import {
  answerSlack,
  recordedSourceFileSchema,
  recordedSourcePath,
  SLACK_WORKSPACE,
  UnrecordedRequestError,
  type RecordedSourceFile,
  type TestPlatform
} from "../../../src/testing/index"
import { outcomes, PASSED } from "../../testing/support"
import { subjectOn } from "./scripted"

// Writes fixtures/recordings/slack/written.json. No test runs it: after a change to a request of the connector or to the made-up
// workspace, run `pnpm exec tsx packages/core/test/connectors/slack/writeRecording.ts` from the repository's root.

/** One exchange as the file holds it. */
type Exchange = NonNullable<RecordedSourceFile["exchanges"]>[number]
/** A request the connector made that nothing was staged for, with the stand-in's reply and the part of the file both belong in. */
interface Learnt {
  part: Part
  exchange: Exchange
}

/** The parts of the file that hold what the stand-in answered, in the file's order: the recording, and the check's own section. */
const PARTS = ["exchanges", "credential"] as const
type Part = (typeof PARTS)[number]
const SOURCE = "slack"
const API = "https://slack.com/api"
const CONTENT_TYPE = "application/json; charset=utf-8"
// The suite's two moments: after all the workspace holds, and a day and an hour before, so that the people's daily read at the
// later brings the one person changed in between, and every message after the earlier lies within the 14 days a look-back reads.
const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-09T09:00:00.000Z"
// The private channel the account reads, and the public one it is offered and did not choose.
const CINDER_WHARF = "C0123ABCD"
const GENERAL = "C0456EFGH"
/** Two messages a page, so that the channel spans three pages and three batches, and no read passes the 20 requests its pace lets go. */
const CONFIG = { containers: [CINDER_WHARF], since: null, options: { pageSize: 2 } }
// The made-up texts no log may hold: the workspace's own, that of the page that does not fit, and the refusals'.
const IN_WORKSPACE = "cinder-wharf"
const IN_MISFITS = "gannet-moraine"
const IN_REFUSALS = "bramble-osprey"
/** How far back a first read at AT reaches: 90 days. */
const OLDEST = "1783850400.000000"
// The first messages of the read channel that the file stages a failure by: the edited one that ends the first page of a first
// read, the deleted one whose placeholder ends the second, and the one on the third that shares the second draft of the floor plan.
const REVIEW_TIME = "1791479144.310000"
const REVIEW_MOVED = "1791373202.008411"
const FILE_SHARED = "1791295431.672310"
// A reply of Slack's, or a message of a page, as an object whose members are kept as they are.
const jsonObjectSchema = z.record(z.string(), z.json())

/**
 * Every version of the read channel and of the people at AT, written down from the made-up workspace and not from what the
 * connector makes of it: its four people, and the ten messages a person posted that a read shows, a deletion among them.
 */
const HOLDS = [
  person("U0123ABCD", 1789459200),
  person("U0789IJKL", 1791568800),
  person("W0456EFGH", 1789459500),
  person("U0246MNOP", 1789459800),
  message("1791191550.481207"),
  // Edited inside the second it was posted in: Slack times the edit by its whole second, which comes before the post's own ts.
  message("1791192011.104882", "1791192011.104882+edited"),
  message("1791536398.000000"),
  message(FILE_SHARED),
  // Deleted while a reply of its thread lives on: Slack shows its placeholder, and its one version is its deletion.
  message(REVIEW_MOVED, "deleted"),
  message("1791373339.551000"),
  message("1791477667.903114"),
  message(REVIEW_TIME, "1791479702.000000+edited"),
  message("1791559330.703114"),
  message("1791622053.091552")
]

/** What a person wrote of the workspace and staged for the suite's checks, with the exchanges that were learnt in their parts. */
function fileOf(learnt: readonly Learnt[]): RecordedSourceFile {
  const of = (part: Part): Exchange[] => learnt.filter((one) => one.part === part).map(({ exchange }) => exchange)
  return {
    source: SOURCE,
    origin: {
      how: "written",
      from: [
        "https://docs.slack.dev/reference/methods/auth.test",
        "https://docs.slack.dev/reference/methods/users.conversations",
        "https://docs.slack.dev/reference/methods/conversations.info",
        "https://docs.slack.dev/reference/methods/conversations.history",
        "https://docs.slack.dev/reference/methods/conversations.replies",
        "https://docs.slack.dev/reference/methods/users.info",
        "https://docs.slack.dev/reference/methods/users.list",
        "https://docs.slack.dev/apis/web-api/pagination",
        "https://docs.slack.dev/apis/web-api/rate-limits"
      ],
      read: "2026-12-06"
    },
    config: CONFIG,
    at: AT,
    during: DURING,
    exchanges: of("exchanges"),
    holds: HOLDS,
    // No edit is declared: one read of Slack shows one version of a message, so the log never holds two of one.
    deleted: [{ source: SOURCE, objectId: `${CINDER_WHARF}:${REVIEW_MOVED}` }],
    credential: {
      exchanges: of("credential"),
      identity: { ref: "slack:user:U0123ABCD", name: "mokafor" },
      // The channel shared with another company is not offered, nor the direct message, which this account does not read.
      containers: [GENERAL, CINDER_WHARF]
    },
    refused: { exchanges: [refused()] },
    underPermitted: { exchanges: [underPermitted()], missing: ["groups:read"] },
    rateLimited: { exchanges: [limited()], retryAt: "2026-10-10T10:00:30.000Z" },
    wrongItem: {
      exchanges: [wrongItem()],
      failures: [{ source: SOURCE, kind: "message", objectId: `${CINDER_WHARF}:${FILE_SHARED}` }],
      unstored: [message(FILE_SHARED)]
    },
    // What the second page brings: the deletion of the first message it shows as a placeholder, and a reply in each of its threads.
    wrongPage: {
      exchanges: [wrongPage()],
      unstored: [message(REVIEW_MOVED, "deleted"), message("1791373339.551000"), message("1791477667.903114")]
    },
    planted: [IN_WORKSPACE, IN_MISFITS, IN_REFUSALS]
  }
}

/** A token Slack does not take: auth.test answers `invalid_auth`, as its page lists it, with words of its own written by hand. */
function refused(): Exchange {
  const { request, response } = answered("POST", `${API}/auth.test`)
  return {
    note: `A token Slack does not take. What it says beside the error is written by hand, around the made-up text ${IN_REFUSALS}.`,
    request,
    response: {
      status: 200,
      headers: { "content-type": CONTENT_TYPE, date: dateOf(response) },
      json: { ok: false, error: "invalid_auth", response_metadata: { messages: [`[ERROR] The token was not taken, says ${IN_REFUSALS}`] } }
    }
  }
}

/** A token granted every scope but `groups:read`: Slack tells a token's scopes in a header, which the check reads of auth.test. */
function underPermitted(): Exchange {
  const { request, response } = answered("POST", `${API}/auth.test`)
  const scopes = SLACK_WORKSPACE.scopes.filter((scope) => scope !== "groups:read").join(",")
  return {
    note: "A token made without groups:read, which lets an app see the names of private channels.",
    request,
    response: { ...response, headers: { ...response.headers, "x-oauth-scopes": scopes } }
  }
}

/** The limit as Slack's page on rate limits gives it: a 429 with `retry-after` in seconds, at the second page of a first read. */
function limited(): Exchange {
  const { request, response } = answered("GET", pageAfter(REVIEW_TIME))
  return {
    note: `The limit meets the second page of a first read, after the first is stored. Its message is written by hand, around ${IN_REFUSALS}.`,
    request,
    response: {
      status: 429,
      headers: { "content-type": CONTENT_TYPE, date: dateOf(response), "retry-after": "30" },
      json: { ok: false, error: "ratelimited", response_metadata: { messages: [`[ERROR] Too many requests, says ${IN_REFUSALS}`] } }
    }
  }
}

/** The third page of a first read as the workspace answers it, but that the message that shares a file has a number for its text. */
function wrongItem(): Exchange {
  const { request, response } = answered("GET", pageAfter(REVIEW_MOVED))
  const page = jsonObjectSchema.parse(response.json)
  const messages = z
    .array(jsonObjectSchema)
    .parse(page.messages)
    .map((shown) => (shown.ts === FILE_SHARED ? { ...shown, text: 14 } : shown))
  return {
    note: `The message that shares the floor plan, with a number where its text belongs: its file's title still holds ${IN_WORKSPACE}.`,
    request,
    response: { ...response, json: { ...page, messages } }
  }
}

/** The second page of a first read as a text that is no JSON, such as a proxy in the way would answer, with a planted text in it. */
function wrongPage(): Exchange {
  const { request, response } = answered("GET", pageAfter(REVIEW_TIME))
  return {
    note: `The second page of a first read as a page of HTML, around the made-up text ${IN_MISFITS}.`,
    request,
    response: {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", date: dateOf(response) },
      body: `<html><body><p>${IN_MISFITS} is no page of history.</p></body></html>`
    }
  }
}

/** The page of the read channel's history that a first read at AT asks for after the page that ended at the message `ts`. */
function pageAfter(ts: string): string {
  return `${API}/conversations.history?channel=${CINDER_WHARF}&limit=2&oldest=${OLDEST}&latest=${ts}&inclusive=false`
}

/** A message of the read channel, by its ts, under the name of its version: the ts itself unless it was edited or deleted. */
function message(ts: string, sourceVersion: string = ts): { source: string; objectId: string; sourceVersion: string } {
  return { source: SOURCE, objectId: `${CINDER_WHARF}:${ts}`, sourceVersion }
}

/** A person of the workspace under the name of their version: when their profile last changed, in ten digits. */
function person(id: string, updated: number): { source: string; objectId: string; sourceVersion: string } {
  return { source: SOURCE, objectId: `slack:user:${id}`, sourceVersion: String(updated).padStart(10, "0") }
}

/** A request with what the stand-in answers it at `moment`, AT when none is given, as the file holds an exchange. */
function answered(method: string, url: string, moment: number = Date.parse(AT)): Exchange {
  const reply = answerSlack({ method, url }, SLACK_WORKSPACE, moment)
  if (reply === undefined) throw new Error(`the stand-in answers no ${method} ${new URL(url).pathname} of the form the connector sent`)
  const { status, headers = {}, body = "" } = reply
  return { request: { method, url }, response: { status, headers, json: z.json().parse(JSON.parse(body)) } }
}

/** The `date` header of a reply the stand-in gave, which every one of its replies carries. */
function dateOf(response: Exchange["response"]): string {
  const date = response.headers?.date
  if (date === undefined) throw new Error("the stand-in gave a reply with no date")
  return date
}

/** The part of the file that a request and its reply belong in: the list of conversations is the check's own. */
function partOf(url: string): Part {
  return new URL(url).pathname === "/api/users.conversations" ? "credential" : "exchanges"
}

/**
 * An HTTP seam that answers whatever the double behind it holds no response for: with the reply learnt for that request
 * before, else with what the stand-in answers at the platform's moment, which it keeps. The double still sees every request,
 * and answers the ones a check stages.
 */
function learning({ http, clock }: TestPlatform, learnt: Map<string, Learnt>): Http {
  return {
    async fetch(input, init) {
      const request = new Request(input, init)
      try {
        return await http.fetch(request.clone(), init)
      } catch (err) {
        if (!(err instanceof UnrecordedRequestError)) throw err
        const key = `${request.method} ${request.url}`
        // The file plays one reply back to every read that asks the same, whenever it asks: the first one learnt.
        const known = learnt.get(key) ?? { part: partOf(request.url), exchange: answered(request.method, request.url, clock.now()) }
        learnt.set(key, known)
        const { status, headers, json } = known.exchange.response
        // Played as the double plays the file back: the body as `JSON.stringify` writes it.
        return new Response(JSON.stringify(json), { status, headers })
      }
    },
    // The stand-in tells of no budget and never limits: what the double holds of one is all there is.
    rateLimit: (host, resource) => http.rateLimit(host, resource),
    limited: (response) => http.limited(response)
  }
}

const learnt = new Map<string, Learnt>()
// What a check says while the requests are learnt is not the file's verdict: the suite runs again below, on the file alone.
await outcomes(subjectOn(recordedSourceFileSchema.parse(fileOf([])), (platform) => learning(platform, learnt)))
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
  process.stdout.write(`wrote ${file}: ${Buffer.byteLength(text)} bytes, ${counted}, and one in each of the five staged sections\n`)
}
