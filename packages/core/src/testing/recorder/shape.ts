import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import type { RecordedExchange } from "../recordedHttp"
import { recordedSourceFileSchema } from "../recordedSource"
import { recordingFiles, recordingsRoot } from "./scan"

/** The shape of a recorded source: for each kind of request, every JSON path its responses showed, with the types seen there. */
export const recordedShapeSchema = z.record(z.string(), z.record(z.string(), z.array(z.string())))
export type RecordedShape = z.output<typeof recordedShapeSchema>

// The members of a recorded source's file that hold exchanges, beside the file's own.
const SECTIONS = ["credential", "refused", "underPermitted", "rateLimited", "wrongItem", "wrongPage", "listing", "fetched"] as const
// Only a plain name is told of a member: a text that a source uses as a key must not reach the shape.
const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
// The part of a path that names a version of a source's API: it holds a digit and is no id.
const VERSION = /^v\d+$/
const graphqlBodySchema = z.object({ query: z.string() })

/** An exchange as a file on disk, a loaded file and a tape hold it: a body is its text or, in a file on disk, the JSON it is. */
interface Exchange {
  request: RecordedExchange["request"] & { json?: unknown }
  response: { status: number; body?: string; json?: unknown }
}

/** A file of a recorded source as far as its shape goes: its exchanges, and those of each section that has any. */
type ShapedFile = { exchanges?: readonly Exchange[] } & Partial<Record<(typeof SECTIONS)[number], { exchanges?: readonly Exchange[] }>>

/** Where the shape of a recorded source's file is kept: beside it, `recorded.json` as `recorded.shape.json`. */
export function shapePath(file: string): string {
  return file.replace(/\.json$/, ".shape.json")
}

/**
 * The shape of every response of a recorded source's file, by the kind of request that was answered. A file as it lies on disk,
 * a loaded file and a tape's exchanges all fit.
 */
export function shapeOf(file: ShapedFile): RecordedShape {
  const shape = new Map<string, Map<string, Set<string>>>()
  const exchanges = [file, ...SECTIONS.map((section) => file[section])].flatMap((part) => part?.exchanges ?? [])
  for (const { request, response } of exchanges) {
    const kind = kindOf(request, response.status)
    const paths = shape.get(kind) ?? new Map<string, Set<string>>()
    // A response with no body, or with one that is no JSON, still gives its kind, with no path.
    shape.set(kind, paths)
    const said = jsonOf(response)
    if (said !== undefined) walk(said, "$", paths)
  }
  // Sorted, so that two recordings of one source differ in their shapes only where the source's answers do.
  return sorted(shape, (paths) => sorted(paths, (types) => [...types].sort()))
}

/** What a shape seen now lacks, shows as another type, or adds, against a shape known before: among the kinds of request both hold. */
export function shapeDifferences(known: RecordedShape, seen: RecordedShape): { gone: string[]; retyped: string[]; added: string[] } {
  const gone: string[] = []
  const retyped: string[] = []
  const added: string[] = []
  for (const [kind, paths] of Object.entries(seen)) {
    const before = known[kind]
    if (before === undefined) continue
    for (const at of Object.keys(before)) if (paths[at] === undefined) gone.push(`${kind} ${at}`)
    // Only a type that was not known is a change: what was null when it was recorded need not be null whenever it is asked for.
    for (const [at, types] of Object.entries(paths)) {
      const were = before[at]
      if (were === undefined) added.push(`${kind} ${at}`)
      else if (types.some((type) => !were.includes(type))) retyped.push(`${kind} ${at} ${were.join("|")} -> ${types.join("|")}`)
    }
  }
  return { gone, retyped, added }
}

/** The name a GraphQL request gives its query, where its body is one and names it. */
export function operationOf(request: { body?: string; json?: unknown }): string | undefined {
  const query = graphqlBodySchema.safeParse(jsonOf(request)).data?.query ?? ""
  return /^\s*query\s+(\w+)/.exec(query)?.[1]
}

/** The shape kept beside a recorded source's file, or undefined where none is kept or it cannot be read as one. */
export function readShape(file: string): RecordedShape | undefined {
  const kept = shapePath(file)
  return fs.existsSync(kept) ? recordedShapeSchema.safeParse(parsed(fs.readFileSync(kept, "utf8"))).data : undefined
}

/**
 * What is wrong with the shapes under the recordings' folder: a recording with none beside it, a shape that is not exactly what
 * its file gives, and a shape with no file. A file written by hand needs none, and is held to the one it has all the same.
 */
export function shapeProblems(root?: string): string[] {
  const folder = recordingsRoot(root)
  const files = recordingFiles(root)
  return files.flatMap((file) => {
    if (file.endsWith(".shape.json")) {
      return files.includes(file.replace(/\.shape\.json$/, ".json")) ? [] : [`${file} is the shape of no file`]
    }
    if (!file.endsWith(".json")) return []
    const read = recordedSourceFileSchema.safeParse(parsed(fs.readFileSync(path.join(folder, file), "utf8")))
    // A file that does not fit the format has no shape to be held to: the test that loads it says what is wrong with it.
    if (!read.success) return []
    if (!files.includes(shapePath(file))) return read.data.origin.how === "recorded" ? [`${file} has no shape beside it`] : []
    // Held as it is written out, so the order of its kinds, its paths and its types counts too.
    const kept = JSON.stringify(readShape(path.join(folder, file)))
    return kept === JSON.stringify(shapeOf(read.data)) ? [] : [`${shapePath(file)} is not the shape of ${file}`]
  })
}

/** The kind of request an exchange is of: its method, its path with every part that holds a digit as `#`, its query's name, its status. */
function kindOf(request: Exchange["request"], status: number): string {
  const parts = new URL(request.url).pathname.split("/").map((part) => (/\d/.test(part) && !VERSION.test(part) ? "#" : part))
  const query = operationOf(request)
  return [request.method, parts.join("/"), ...(query === undefined ? [] : [query]), status].join(" ")
}

/** Adds a value's type to the types seen at its path, and walks on into an array's items and an object's members. */
function walk(value: unknown, at: string, paths: Map<string, Set<string>>): void {
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
  paths.set(at, (paths.get(at) ?? new Set<string>()).add(type))
  if (Array.isArray(value)) for (const item of value) walk(item, `${at}[]`, paths)
  else if (typeof value === "object" && value !== null) {
    for (const [key, member] of Object.entries(value)) walk(member, `${at}.${PLAIN_KEY.test(key) ? key : "?"}`, paths)
  }
}

/** A body as the JSON it is, given so or as its text; undefined, which no JSON text gives, for no body and for one that is no JSON. */
function jsonOf({ body, json }: { body?: string; json?: unknown }): unknown {
  if (json !== undefined || body === undefined) return json
  return parsed(body)
}

/** A text as the JSON it is, or undefined for a text that is none. */
export function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the text, so it is dropped: what is undefined fits no schema and shows no path.
    return undefined
  }
}

/** A map as an object whose keys come in order, each value as `written` gives it. */
function sorted<Value, Written>(map: Map<string, Value>, written: (value: Value) => Written): Record<string, Written> {
  return Object.fromEntries([...map].sort(([first], [second]) => (first < second ? -1 : 1)).map(([key, value]) => [key, written(value)]))
}
