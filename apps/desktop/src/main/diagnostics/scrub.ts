import { redact } from "@kuroko/core/client"
import type { Settings } from "@kuroko/protocol"

/** What names this Mac, its user and the places the core sends to in providers' stead: no export holds it. */
export interface Identity {
  /** The home folder, as `os.homedir()` gives it: an export says `~`. */
  home: string
  /** The user's short name, as `os.userInfo().username` gives it: an export says `<user>`. */
  user: string
  /** This Mac's name, as `os.hostname()` gives it: an export says `<mac>`. */
  host: string
  /** The hostnames `endpointHosts` gives of the core's settings: an export says `<endpoint>`. Null when the core did not answer. */
  endpoints: readonly string[] | null
}

/** How many characters of a string a line of the core's log keeps in an export: a longer one in a log is a mistake to be found. */
const LONGEST_CORE_STRING = 200
/** The levels the core's log writes its records at. */
const CORE_LEVELS: ReadonlySet<unknown> = new Set(["debug", "info", "warn", "error"])
/** The members every record of the core's log opens with, its logger's time and level and its code's own words: kept as they are. */
const FIXED_MEMBERS: ReadonlySet<string> = new Set(["t", "level", "scope", "event"])
/** A name the core's code could give a member of a record. */
const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
/** The members in which the core's log names a host, an address set in a provider's stead among them. */
const HOST_MEMBERS: ReadonlySet<string> = new Set(["host", "hosts", "message"])

/** The hostnames of the addresses the settings put in place of the model and speech-to-text providers' own, lowercased. */
export function endpointHosts(settings: Pick<Settings, "models.endpoints" | "stt.endpoints">): string[] {
  return [...Object.values(settings["models.endpoints"]), ...Object.values(settings["stt.endpoints"])]
    .filter((address) => address !== undefined)
    .map((address) => new URL(address).hostname.toLowerCase())
}

/** Cuts keys short (the core's `redact`), then puts `<endpoint>`, `~`, `<mac>` and `<user>` in place of what `identity` names. */
export function scrub(text: string, identity: Identity): string {
  const { home, user, host, endpoints } = identity
  // The longer names first: the home folder holds the user's name, and this Mac's name may.
  const names: ReadonlyArray<readonly [name: string, mark: string, wordOnly: boolean]> = [
    ...(endpoints ?? []).map((endpoint) => [endpoint, "<endpoint>", false] as const),
    [home, "~", false],
    [host, "<mac>", true],
    [host.split(".")[0], "<mac>", true],
    [user, "<user>", true]
  ]
  const redacted = redact(text)
  // A pattern is built only for a name found in some case: building one costs ten times the search, and most texts hold none.
  const found = redacted.toUpperCase()
  return names
    .filter(([name]) => name !== "" && found.includes(name.toUpperCase()))
    .reduce((scrubbed, [name, mark, wordOnly]) => scrubbed.replace(namePattern(name, wordOnly), mark), redacted)
}

/** A line of the core's log as an export holds it, or null for a line that is not one of that log's records. */
export function exportedCoreLine(line: string, identity: Identity): string | null {
  const members = membersOf(line)
  if (members === null) return null
  const { t, level, scope, event } = Object.fromEntries(members)
  if (typeof t !== "string" || !CORE_LEVELS.has(level) || typeof scope !== "string" || typeof event !== "string") return null
  const kept = members.filter(([name]) => !FIXED_MEMBERS.has(name)).flatMap(([name, value]) => keptMember(name, value, identity))
  // Made in one step, not member by member: a member named __proto__ assigned to an object is lost.
  return JSON.stringify(Object.fromEntries([["t", t], ["level", level], ["scope", scope], ["event", event], ...kept]))
}

/** The members of the JSON object a line holds, in their order, or null for a line that holds no such object. */
function membersOf(line: string): Array<[string, unknown]> | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    // Not a line the core's logger wrote whole: the export leaves it out, and counts it.
    return null
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.entries(value) : null
}

/** A member as an export keeps it: a number, a boolean or null as it is, a string scrubbed and cut; nothing of any other. */
function keptMember(name: string, value: unknown, identity: Identity): Array<[string, string | number | boolean | null]> {
  if (!PLAIN_IDENTIFIER.test(name)) return []
  if (typeof value === "number" || typeof value === "boolean" || value === null) return [[name, value]]
  if (typeof value !== "string") return []
  // Until the core has said which hosts stand in providers' stead, there is no telling them from the rest of such a member.
  if (identity.endpoints === null && HOST_MEMBERS.has(name)) return [[name, `[${value.length} characters left out]`]]
  return [[name, cut(scrub(value, identity), LONGEST_CORE_STRING)]]
}

/** A text whole, or its first `longest` characters and a mark where it was cut. */
function cut(text: string, longest: number): string {
  return text.length > longest ? `${text.slice(0, longest)}…[cut]` : text
}

/** Finds a name in any case: wherever it stands, or only where it stands as a word of its own. */
function namePattern(name: string, wordOnly: boolean): RegExp {
  return new RegExp(wordOnly ? `(?<!\\w)${escaped(name)}(?!\\w)` : escaped(name), "gi")
}

/** A text written as a regular expression that matches that text alone. */
function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
