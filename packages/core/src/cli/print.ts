import type { MethodResult } from "@kuroko/protocol"

type Health = MethodResult<"health">
type Account = MethodResult<"sources.list">["accounts"][number]
type Search = MethodResult<"search.query">
type Seeded = MethodResult<"dev.seed">
type Rebuilt = MethodResult<"index.rebuild">
type Settings = MethodResult<"settings.get">["settings"]
type SecretStatus = MethodResult<"secrets.status">["secrets"][number]

// What a terminal acts on instead of showing: the control characters of ASCII, line breaks among them, and those above them.
const CONTROL_CHARACTER = /\p{Cc}/gu

/**
 * Text that came from a source, a file's name or another process, as it may be printed: every control character is
 * written out as its code, so that none can move the cursor, colour the screen or pass for a line of its own.
 */
export function printable(text: string): string {
  return text.replace(CONTROL_CHARACTER, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

/** The health of a core and what it holds, a line for each fact. */
export function describeStatus(health: Health, accounts: Account[]): string {
  const { p50, p99 } = health.eventLoopDelayMs
  const { pending, running, failed } = health.jobs
  return lines([
    `status: ${health.status}`,
    `core version: ${printable(health.coreVersion)}`,
    `uptime: ${health.uptimeMs} ms`,
    `schema version: ${health.schemaVersion}`,
    `vector search: ${health.vectorSearch ? "available" : "unavailable"}`,
    `event-loop delay: p50 ${p50.toFixed(1)} ms, p99 ${p99.toFixed(1)} ms`,
    `background jobs: ${pending} waiting, ${running} running, ${failed} failed`,
    ...(accounts.length === 0 ? ["sources: none"] : ["sources:", ...accounts.flatMap(accountLines).map((line) => `  ${line}`)])
  ])
}

/** Each connected account with what it holds, and under it each of its streams with how its last runs went. */
export function describeSources(accounts: Account[]): string {
  return lines(accounts.length === 0 ? ["no sources are connected"] : accounts.flatMap(accountLines))
}

/** Each hit by rank with its title, source and date, and under it the stretch of text that matched. */
export function describeSearch({ hits, vectorSearch }: Search): string {
  const found = hits.flatMap(({ title, source, ts, snippet }, index) => {
    const rank = `${index + 1}. `
    return [`${rank}${printable(title)} (${printable(source)}, ${ts.slice(0, 10)})`, `${" ".repeat(rank.length)}${printable(snippet)}`]
  })
  // Said every time, so that a list from keyword search alone is never taken for all there is to find.
  return lines([...(hits.length === 0 ? ["no hits"] : found), `keyword search only: vector search is ${vectorSearch}`])
}

/** What an account holds after a load, and how many events the load left for a later one. */
export function describeSeed({ accountId, streams, events, chunks, heldBack }: Seeded): string {
  const holds = [counted(streams, "stream"), counted(events, "event"), counted(chunks, "chunk")].join(", ")
  const left = `${counted(heldBack, "event")} ${heldBack === 1 ? "was" : "were"} left for a later seed`
  // Said with its reason: a file whose dates run past today loads another amount on another day.
  const later = heldBack === 0 ? [] : [`${left}: a stream is read up to its first event dated after now`]
  return lines([`seeded ${printable(accountId)}: ${holds}`, ...later])
}

/** What to tell of the items a load read that are not events. */
export function describeRejected(rejected: number): string {
  return rejected === 1
    ? "1 item is not an event and was left out: correct its line and seed again"
    : `${rejected} items are not events and were left out: correct their lines and seed again`
}

/** Each account whose chunks were cut again, with how many units that was and how many chunks they came to. */
export function describeRebuild({ accounts }: Rebuilt): string {
  const rebuilt = accounts.map(({ accountId, units, chunks }) => {
    return `rebuilt the index of ${printable(accountId)}: ${counted(units, "unit")}, ${counted(chunks, "chunk")}`
  })
  return lines(accounts.length === 0 ? ["no sources are connected: there is nothing to rebuild"] : rebuilt)
}

/** What to tell of the units a rebuild could not derive. */
export function describeNotDerived(failed: number): string {
  return failed === 1
    ? "1 unit could not be derived and keeps the chunks it had: the core's log names its error"
    : `${failed} units could not be derived and keep the chunks they had: the core's log names their errors`
}

/** Each setting on a line of its own. Its value is written as JSON, so a text shows its quotes, and its line breaks as their codes. */
export function describeSettings(settings: Settings): string {
  return lines(Object.entries(settings).map(([key, value]) => `${key}: ${printable(JSON.stringify(value))}`))
}

/** Each name a key can have on a line of its own, with whether a key is set under it. No key is printed: the core answers with none. */
export function describeSecrets(secrets: SecretStatus[]): string {
  return lines(secrets.map(({ name, set }) => `${name}: ${set ? "set" : "not set"}`))
}

/** "1 event", "2 events". */
export function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

function accountLines({ accountId, source, label, status, streams, events, chunks, failures }: Account): string[] {
  const holds = [counted(events, "event"), counted(chunks, "chunk"), counted(failures, "failure")].join(", ")
  return [
    `${printable(accountId)}: ${printable(source)} ${printable(JSON.stringify(label))}, ${status}, ${holds}`,
    ...streams.map(({ stream, lastOkAt, lastError }) => {
      // A run reads a stream up to the moment it began, which for a made-up workspace can lie before the file's end.
      const read = lastOkAt === null ? "never read through" : `last read at ${lastOkAt}`
      return `  ${printable(stream)}: ${read}${lastError === null ? "" : `, last run failed with ${printable(lastError)}`}`
    })
  ]
}

function lines(text: string[]): string {
  return text.map((line) => `${line}\n`).join("")
}
