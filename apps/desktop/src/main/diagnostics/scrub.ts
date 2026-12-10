import { redact } from "@kuroko/core/client"
import type { Settings } from "@kuroko/protocol"

/** What names this Mac, its user, the chosen microphone and the places the core sends to in providers' stead: no export holds it. */
export interface Identity {
  /** The home folder, as `os.homedir()` gives it: an export says `~`. */
  home: string
  /** The user's short name, as `os.userInfo().username` gives it: an export says `<user>`. */
  user: string
  /** This Mac's name, as `os.hostname()` gives it: an export says `<mac>`. */
  host: string
  /** The id of the microphone the shell's settings hold, or null for the default: an export says `<microphone>`. */
  microphoneId: string | null
  /**
   * The hostnames `endpointHosts` gives of the core's settings, and those `unknownHosts` finds in its logs: an export says
   * `<endpoint>`. Null when the core did not answer.
   */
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
/** How many characters of a line of the shell's log an export keeps after its time, level and scope. */
const LONGEST_SHELL_REST = 500
/** A line as the shell's logger writes one: its ISO time, its level padded to five characters, its scope in brackets, the rest. */
const SHELL_LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (DEBUG|INFO |WARN |ERROR) \[([^\]]{1,100})\] (.*)$/
/** The scopes the shell's own code logs under: of a line of any other, a window's or the console's among them, the rest is left out. */
const OWN_SCOPES: ReadonlySet<string> = new Set([
  "answers",
  "app",
  "bridge",
  "capture",
  "core",
  "diagnostics",
  "doctor",
  "meeting",
  "permissions",
  "settings",
  "sources",
  "vault"
])
/** A member naming a microphone by its id, as a change of settings once did: a line older than the choice now names another. */
const DEVICE_MEMBER = /"device":"(?!default")(?:[^"\\]|\\.)*"/g

/** The hostnames of the addresses the settings put in place of the model and speech-to-text providers' own, lowercased. */
export function endpointHosts(settings: Pick<Settings, "models.endpoints" | "stt.endpoints">): string[] {
  return [...Object.values(settings["models.endpoints"]), ...Object.values(settings["stt.endpoints"])]
    .filter((address) => address !== undefined)
    .map((address) => new URL(address).hostname.toLowerCase())
}

/** Cuts keys short (the core's `redact`), then puts `<microphone>`, `<endpoint>`, `~`, `<mac>` and `<user>` for what `identity` names. */
export function scrub(text: string, identity: Identity): string {
  const { home, user, host, microphoneId, endpoints } = identity
  // The longer names first: a device's id or a host may hold a host, the home folder holds the user's name, and this Mac's name may.
  const names: ReadonlyArray<readonly [name: string, mark: string, wordOnly: boolean]> = [
    [microphoneId ?? "", "<microphone>", false],
    ...[...(endpoints ?? [])].sort((one, other) => other.length - one.length).map((endpoint) => [endpoint, "<endpoint>", false] as const),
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

/** The hostnames a line of the core's log names in its `host` and `hosts` members, lowercased and without a port. */
export function loggedHosts(line: string): string[] {
  return (membersOf(line) ?? [])
    .flatMap(([name, value]) => ((name === "host" || name === "hosts") && typeof value === "string" ? value.split(" ") : []))
    .filter((host) => host !== "")
    .map((host) => host.replace(/:\d+$/, "").toLowerCase())
}

/** A line of the shell's log as an export holds it, or null for a line that is not of that log's form. */
export function exportedShellLine(line: string, identity: Identity): string | null {
  const match = SHELL_LINE.exec(line)
  if (match === null) return null
  const [, time, level, scope, rest] = match
  // A window's text and the console's are written as they came, and may quote anything a meeting or a source said.
  const kept = OWN_SCOPES.has(scope)
    ? cut(scrub(rest, identity).replace(DEVICE_MEMBER, '"device":"<microphone>"'), LONGEST_SHELL_REST)
    : `[${rest.length} characters left out]`
  return `${time} ${level} [${scope}] ${kept}`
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
