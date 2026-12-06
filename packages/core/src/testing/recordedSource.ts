import fs from "node:fs"
import path from "node:path"
import { describeIssues } from "@kuroko/protocol"
import { z } from "zod"
import { isoTimeSchema } from "../connectors/contract"
import { KurokoError } from "../platform/errors"
import type { RecordedSource } from "./connectorSuite"
import type { RecordedExchange } from "./recordedHttp"

// Found from this file's own place, not the working directory, so it is the same folder wherever the tests are run from.
const RECORDINGS = path.resolve(import.meta.dirname, "../../../../fixtures/recordings")
const NAME = /^[a-z][a-z0-9-]*$/
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
// What a file that holds responses declares, by where they come from: a failure is staged by hand, and a recording has none.
const DECLARED = {
  written: ["credential", "refused", "rateLimited", "wrongItem", "wrongPage", "planted"],
  recorded: ["credential", "planted"]
} as const

// A body is given as text or, where it is JSON, as the JSON itself, which is played back as `JSON.stringify` writes it.
const messageShape = { body: z.string().optional(), json: z.json().optional() }
const oneBody = (message: { body?: string; json?: unknown }): boolean => message.body === undefined || message.json === undefined
const bodyOf = ({ body, json }: { body?: string; json?: unknown }): string | undefined => (json === undefined ? body : JSON.stringify(json))
// The statuses whose response has no body: the platform refuses to build one with any, an empty text included.
const BODILESS: ReadonlySet<number> = new Set([204, 205, 304])
const bodiless = (response: { status: number; body?: string; json?: unknown }): boolean =>
  !BODILESS.has(response.status) || (response.json === undefined && (response.body ?? "") === "")
const exchangeSchema = z
  .strictObject({
    /** What the exchange is there for, for whoever reads the file: it is not played back. */
    note: z.string().min(1).optional(),
    request: z.strictObject({ method: z.string().regex(/^[A-Z]+$/), url: z.url(), ...messageShape }).refine(oneBody),
    response: z
      .strictObject({ status: z.int().min(200).max(599), headers: z.record(z.string(), z.string()).optional(), ...messageShape })
      .refine(oneBody)
      .refine(bodiless)
  })
  .transform(({ request, response }): RecordedExchange => ({
    request: { method: request.method, url: request.url, body: bodyOf(request) },
    response: { status: response.status, headers: response.headers, body: BODILESS.has(response.status) ? undefined : bodyOf(response) }
  }))
const exchanges = z.array(exchangeSchema).optional()
const objectSchema = z.strictObject({ source: z.string().min(1), objectId: z.string().min(1) })
const versionSchema = objectSchema.extend({ sourceVersion: z.string().min(1) })
const failureSchema = objectSchema.extend({ kind: z.string().min(1) })

/** Where a recorded source's responses come from: written by hand from the pages named, read on that day, or recorded on a day. */
const originSchema = z.discriminatedUnion("how", [
  z.strictObject({ how: z.literal("written"), from: z.array(z.string().min(1)).min(1), read: DAY }),
  z.strictObject({ how: z.literal("recorded"), on: DAY })
])

/** One recorded source as its file holds it: `fixtures/recordings/<source>/<name>.json`. */
export const recordedSourceFileSchema = z.strictObject({
  /** The source the responses are of: the name of the folder the file lies in. */
  source: z.string().regex(NAME),
  origin: originSchema,
  /** The account's configuration the connector was built from when these responses were made. */
  config: z.strictObject({
    containers: z.array(z.string().min(1)),
    since: isoTimeSchema.nullable(),
    options: z.record(z.string(), z.json())
  }),
  at: isoTimeSchema,
  during: isoTimeSchema,
  exchanges,
  holds: z.array(versionSchema),
  edited: z.array(versionSchema).optional(),
  deleted: z.array(objectSchema).optional(),
  missing: z.array(objectSchema).optional(),
  credential: z
    .strictObject({
      exchanges,
      identity: z.strictObject({ ref: z.string().min(1), name: z.string().min(1) }).nullable(),
      containers: z.array(z.string().min(1))
    })
    .optional(),
  refused: z.strictObject({ exchanges }).optional(),
  underPermitted: z.strictObject({ exchanges, missing: z.array(z.string().min(1)) }).optional(),
  rateLimited: z.strictObject({ exchanges, retryAt: isoTimeSchema.nullable() }).optional(),
  wrongItem: z.strictObject({ exchanges, failures: z.array(failureSchema).min(1), unstored: z.array(versionSchema) }).optional(),
  wrongPage: z.strictObject({ exchanges, unstored: z.array(versionSchema).min(1) }).optional(),
  planted: z.array(z.string().min(4)).optional(),
  listing: z.strictObject({ exchanges }).optional(),
  fetched: z
    .strictObject({ exchanges, live: z.array(versionSchema), deleted: z.array(objectSchema), hidden: z.array(objectSchema) })
    .optional()
})

/** What a recorded source's file holds, as it is written: a recorder builds one of these and writes it as JSON. */
export type RecordedSourceFile = z.input<typeof recordedSourceFileSchema>

/** A recorded source as the suite takes it, with the source it is of, where its responses come from and what they were made with. */
export type LoadedRecordedSource = RecordedSource & Pick<z.output<typeof recordedSourceFileSchema>, "source" | "origin" | "config">

/** The file of a recorded source: `<root>/<source>/<name>.json`, under the repository's `fixtures/recordings` when no root is given. */
export function recordedSourcePath(source: string, name: string, root: string = RECORDINGS): string {
  if (!NAME.test(source) || !NAME.test(name)) throw new KurokoError("a recorded source is named in lower-case letters, digits and hyphens")
  return path.join(root, source, `${name}.json`)
}

/**
 * Reads one recorded source for the shared suite. It throws, naming the file and never what it holds, when the file does not
 * fit its schema, lies under another source's folder, or plays responses and leaves out a section its origin can stage.
 */
export function loadRecordedSource(source: string, name: string, root?: string): LoadedRecordedSource {
  const file = recordedSourcePath(source, name, root)
  const where = `the recorded source ${source}/${name}`
  let content: unknown
  try {
    content = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (err) {
    // A parser's message quotes the file, which holds what a source said: only the kind of failure is passed on.
    throw new KurokoError(`${where} cannot be read: ${err instanceof SyntaxError ? "it is not JSON" : "its file cannot be opened"}`)
  }
  const parsed = recordedSourceFileSchema.safeParse(content)
  if (!parsed.success) throw new KurokoError(`${where} does not fit the format: ${describeIssues(parsed.error)}`)
  if (parsed.data.source !== source) throw new KurokoError(`${where} says it is of another source`)
  if (parsed.data.during >= parsed.data.at) throw new KurokoError(`${where} has its moment inside the recording at or after its end`)
  const { origin, exchanges: played = [], planted = [] } = parsed.data
  const declared = DECLARED[origin.how]
  const lacking = declared.find((section) => (section === "planted" ? planted.length === 0 : parsed.data[section] === undefined))
  if (played.length > 0 && lacking !== undefined) {
    throw new KurokoError(`${where} leaves out ${lacking}: a ${origin.how} source that holds responses declares ${declared.join(", ")}`)
  }
  return parsed.data
}
