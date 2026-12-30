import { DatabaseSync } from "node:sqlite"
import { z } from "zod"
import type { WorkerTasks } from "../platform/workers"

/** The task that looks through the copies of code: a pattern a model wrote can run for ever, so it runs in a thread that can be ended. */
export const CODE_TASK = "code"

/** The most paths one find names. */
export const MOST_PATHS = 60
/** The most lines one search shows. */
export const MOST_MATCHES = 40
/** The most lines one read shows. */
export const MOST_LINES = 160
/** The most characters one read shows. */
export const MOST_READ_CHARS = 24_000

const MATCH_CHARS = 220
const LINE_CHARS = 1_000
// How deep the map of the folders goes, less deep where it would be longer than this; and from how many folders inside one
// that folder is told as one line.
const MAP_DEPTH = 5
const MAP_CHARS = 20_000
const MOST_FOLDERS_INSIDE = 60
const README_CHARS = 6_000
const README = /^readme(?:\.(?:md|txt|rst))?$/i
const TEST = /(?:^|\/)(?:tests?|__tests__|e2e|testing|specs?)\/|\.(?:test|spec)\.[^/]+$/i

/** What a model may ask of the code. */
export const CODE_CALL_SCHEMA = z.discriminatedUnion("tool", [
  z.object({ tool: z.literal("find_files"), part: z.string().min(1).max(200) }),
  z.object({ tool: z.literal("search_code"), pattern: z.string().min(1).max(500), under: z.string().max(200).nullable() }),
  z.object({ tool: z.literal("read_file"), path: z.string().min(1).max(1_000), from: z.int(), to: z.int() })
])
export type CodeCall = z.output<typeof CODE_CALL_SCHEMA>

const INPUT_SCHEMA = z.strictObject({
  file: z.string(),
  /** The copies to look through, each with what its paths open with. */
  copies: z.array(z.strictObject({ id: z.int(), prefix: z.string() })),
  /** The calls to run; null asks for the map of the folders. */
  calls: z.array(CODE_CALL_SCHEMA).nullable()
})
export type CodeTaskInput = z.input<typeof INPUT_SCHEMA>

/** Lines of a file as they were shown, one after another. */
const SHOWN_SCHEMA = z.strictObject({
  copy: z.int(),
  /** The commit the lines are of. */
  commit: z.string(),
  path: z.string(),
  /** The id of the file's content, which stays the same for as long as the file does. */
  blob: z.string(),
  from: z.int(),
  lines: z.array(z.string())
})
export type ShownCode = z.output<typeof SHOWN_SCHEMA>

const RESULT_SCHEMA = z.strictObject({ text: z.string(), found: z.int(), shown: z.array(SHOWN_SCHEMA) })
/** What one call came to: what the model is told, how much it found, and the lines it was shown. */
export type CodeResult = z.output<typeof RESULT_SCHEMA>

/** What the task answers: a result for each call, or the map of the folders as the one result. */
export const CODE_OUTPUT_SCHEMA = z.strictObject({ results: z.array(RESULT_SCHEMA) })

interface Copy {
  id: number
  prefix: string
  commit: string
}

interface FileText {
  copy: Copy
  /** The path as a model is shown it. */
  path: string
  blob: string
  text: string
}

type SearchCall = Extract<CodeCall, { tool: "search_code" }>

/** What the core's worker threads run to look through code, by name. */
export const CODE_TASKS: WorkerTasks = {
  [CODE_TASK]: (input) => {
    const { file, copies, calls } = INPUT_SCHEMA.parse(JSON.parse(new TextDecoder().decode(input)))
    const database = new DatabaseSync(file, { readOnly: true })
    try {
      // One view of the file for the whole task: a copy that is replaced meanwhile is seen as it was or as it is, never as a mix.
      database.exec("BEGIN")
      const held = copies.flatMap(({ id, prefix }): Copy[] => {
        const row = database.prepare("SELECT commit_id AS held FROM repository WHERE id = ? AND commit_id IS NOT NULL").get(id)
        return typeof row?.held === "string" ? [{ id, prefix, commit: row.held }] : []
      })
      const results = calls === null ? [mapOf(database, held)] : resultsOf(database, held, calls)
      return Promise.resolve({ results } satisfies z.input<typeof CODE_OUTPUT_SCHEMA>)
    } finally {
      database.close()
    }
  }
}

function pathsOf(database: DatabaseSync, { id, prefix }: Copy): string[] {
  const rows = database
    .prepare("SELECT f.path FROM file f JOIN blob b ON b.id = f.blob WHERE f.repository = ? AND b.text IS NOT NULL ORDER BY f.path")
    .all(id)
  return rows.map(({ path }) => `${prefix}${String(path)}`)
}

function* textsOf(database: DatabaseSync, copies: readonly Copy[]): Generator<FileText> {
  const read = database.prepare(
    "SELECT f.path, b.sha, b.text FROM file f JOIN blob b ON b.id = f.blob WHERE f.repository = ? AND b.text IS NOT NULL ORDER BY f.path"
  )
  for (const copy of copies) {
    for (const { path, sha, text } of read.iterate(copy.id)) {
      yield { copy, path: `${copy.prefix}${String(path)}`, blob: String(sha), text: String(text) }
    }
  }
}

function resultsOf(database: DatabaseSync, copies: readonly Copy[], calls: readonly CodeCall[]): CodeResult[] {
  // Every search of a round goes through the files together: reading them is most of what a search takes.
  const searches = new Map(calls.flatMap((call) => (call.tool === "search_code" ? [[call, searchOf(call)] as const] : [])))
  const running = [...searches.values()].filter((search) => search !== undefined)
  if (running.length > 0) for (const file of textsOf(database, copies)) for (const search of running) search.look(file)
  return calls.map((call) => {
    if (call.tool === "find_files") return findFiles(database, copies, call.part)
    if (call.tool === "read_file") return readFile(database, copies, call)
    return searches.get(call)?.result() ?? { text: "Not run: the pattern is no regular expression.", found: 0, shown: [] }
  })
}

function findFiles(database: DatabaseSync, copies: readonly Copy[], part: string): CodeResult {
  const wanted = part.toLowerCase()
  const found = copies.flatMap((copy) => pathsOf(database, copy)).filter((path) => path.toLowerCase().includes(wanted))
  if (found.length === 0) return { text: "No file has that in its path.", found: 0, shown: [] }
  const listed = testsLast(found, (path) => path).slice(0, MOST_PATHS)
  return { text: `${found.length} ${found.length === 1 ? "file" : "files"}\n${listed.join("\n")}`, found: found.length, shown: [] }
}

/** The team's own code before its tests: a test repeats the words of what it tests, and would fill the list. */
function testsLast<T>(items: readonly T[], pathOf: (item: T) => string): T[] {
  return [...items.filter((item) => !TEST.test(pathOf(item))), ...items.filter((item) => TEST.test(pathOf(item)))]
}

/** One search as the files go by; undefined for a pattern that is no regular expression. */
function searchOf({ pattern, under }: SearchCall): { look(file: FileText): void; result(): CodeResult } | undefined {
  let inLine: RegExp
  let inFile: RegExp
  try {
    inLine = new RegExp(pattern, "i")
    // Asked of a whole file first: most files hold no match, and are then never cut into lines.
    inFile = new RegExp(pattern, "im")
  } catch {
    return undefined
  }
  const folder = under?.toLowerCase() ?? ""
  // Kept apart up to the limit each, so that neither a long list of tests nor one of code is held whole.
  const kept = { code: new Array<ShownCode>(), tests: new Array<ShownCode>() }
  let total = 0
  return {
    look({ copy, path, blob, text }) {
      if (!path.toLowerCase().includes(folder) || !inFile.test(text)) return
      const list = TEST.test(path) ? kept.tests : kept.code
      for (const [index, line] of linesOf(text).entries()) {
        if (!inLine.test(line)) continue
        total += 1
        if (list.length < MOST_MATCHES)
          list.push({ copy: copy.id, commit: copy.commit, path, blob, from: index + 1, lines: [cut(line, LINE_CHARS)] })
      }
    },
    result() {
      if (total === 0) return { text: "No line matches.", found: 0, shown: [] }
      const shown = [...kept.code, ...kept.tests].slice(0, MOST_MATCHES)
      const listed = shown.map(({ path, from, lines }) => `${path}:${from}: ${cut((lines[0] ?? "").trim(), MATCH_CHARS)}`)
      const opening = `${total} ${total === 1 ? "line matches" : "lines match"}${total > shown.length ? `, the first ${shown.length}` : ""}`
      return { text: [opening, ...listed].join("\n"), found: total, shown }
    }
  }
}

function readFile(database: DatabaseSync, copies: readonly Copy[], call: Extract<CodeCall, { tool: "read_file" }>): CodeResult {
  const read = database.prepare("SELECT b.sha, b.text FROM file f JOIN blob b ON b.id = f.blob WHERE f.repository = ? AND f.path = ?")
  for (const copy of copies) {
    if (!call.path.startsWith(copy.prefix)) continue
    const { sha, text } = read.get(copy.id, call.path.slice(copy.prefix.length)) ?? {}
    if (typeof sha !== "string" || typeof text !== "string") continue
    const lines = linesOf(text)
    const from = Math.min(Math.max(1, call.from), lines.length)
    const taken: string[] = []
    let chars = 0
    for (const line of lines.slice(from - 1, Math.min(Math.max(from, call.to), from + MOST_LINES - 1))) {
      const shown = cut(line, LINE_CHARS)
      chars += shown.length
      if (chars > MOST_READ_CHARS && taken.length > 0) break
      taken.push(shown)
    }
    const to = from + taken.length - 1
    const numbered = taken.map((line, index) => `${from + index}: ${line}`)
    return {
      text: [`${call.path}, lines ${from} to ${to} of ${lines.length}`, ...numbered].join("\n"),
      found: taken.length,
      shown: [{ copy: copy.id, commit: copy.commit, path: call.path, blob: sha, from, lines: taken }]
    }
  }
  return { text: "There is no such file.", found: 0, shown: [] }
}

/** The folders with how many files each holds, and how each repository's own README opens: where a search can begin. */
function mapOf(database: DatabaseSync, copies: readonly Copy[]): CodeResult {
  const paths = copies.flatMap((copy) => pathsOf(database, copy))
  let depth = MAP_DEPTH
  let folders = foldersOf(paths, depth)
  while (depth > 1 && folders.join("\n").length > MAP_CHARS) folders = foldersOf(paths, --depth)
  const readmes = copies.flatMap(({ id, prefix, commit }): ShownCode[] => {
    const rows = database
      .prepare("SELECT f.path, b.sha, b.text FROM file f JOIN blob b ON b.id = f.blob WHERE f.repository = ? AND f.path LIKE 'readme%'")
      .all(id)
    const readme = rows.find(({ path, text }) => README.test(String(path)) && typeof text === "string")
    if (readme === undefined) return []
    const lines = linesOf(String(readme.text).slice(0, Math.floor(README_CHARS / copies.length)))
    return [{ copy: id, commit, path: `${prefix}${String(readme.path)}`, blob: String(readme.sha), from: 1, lines }]
  })
  const opened = readmes.map(({ path, lines }) => `${path}:\n${lines.join("\n")}`)
  const text = [`Folders, with how many files each holds:\n${folders.join("\n")}`, ...opened].join("\n\n")
  return { text, found: paths.length, shown: readmes }
}

function foldersOf(paths: readonly string[], depth: number): string[] {
  const counts = new Map<string, number>()
  for (const path of paths) {
    const folder = path.split("/").slice(0, -1).slice(0, depth).join("/")
    counts.set(folder, (counts.get(folder) ?? 0) + 1)
  }
  const inside = new Map<string, Set<string>>()
  for (const folder of counts.keys()) {
    folder.split("/").forEach((part, index, parts) => {
      const parent = parts.slice(0, index).join("/")
      inside.set(parent, (inside.get(parent) ?? new Set<string>()).add(part))
    })
  }
  // A folder of very many folders is told as one line, or the map would be longer than what it is a map of.
  for (const [parent, children] of inside) {
    if (parent === "" || children.size <= MOST_FOLDERS_INSIDE) continue
    let held = 0
    for (const [folder, count] of counts) {
      if (folder !== parent && !folder.startsWith(`${parent}/`)) continue
      held += count
      counts.delete(folder)
    }
    counts.set(parent, held)
  }
  return [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([folder, count]) => `${folder === "" ? "." : folder}/ (${count})`)
}

function linesOf(text: string): string[] {
  return text.split(/\r?\n/)
}

function cut(line: string, chars: number): string {
  return line.length > chars ? `${line.slice(0, chars)}…` : line
}
