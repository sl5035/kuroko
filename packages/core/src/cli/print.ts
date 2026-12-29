import { isSourceName, SOURCE_SECRET_SLOTS, type DoctorCheck, type EventParams, type MethodResult } from "@kuroko/protocol"

type Health = MethodResult<"health">
type Account = MethodResult<"sources.list">["accounts"][number]
type Preparing = NonNullable<Account["preparing"]>
type Search = MethodResult<"search.query">
type Seeded = MethodResult<"dev.seed">
type Rebuilt = MethodResult<"index.rebuild">
type TimelineRebuilt = MethodResult<"facts.rebuild">
type Settings = MethodResult<"settings.get">["settings"]
type SecretStatus = MethodResult<"secrets.status">["secrets"][number]
type Meeting = MethodResult<"meetings.list">["meetings"][number]
type Line = Pick<MethodResult<"meetings.get">["lines"][number], "channel" | "startMs" | "text" | "echo">
type Usage = MethodResult<"usage.summary">
type Facts = MethodResult<"facts.get">
type Fact = Facts["facts"][number]["history"][number]
type AnswerLine = EventParams<"answer.line">["line"]
type AnswerCitation = EventParams<"answer.citations">["citations"][number]
type AnswerEnd = EventParams<"answer.done">
type Legs = Search["legs"]

// What a terminal acts on instead of showing: the control characters of ASCII, line breaks among them, and those above them.
const CONTROL_CHARACTER = /\p{Cc}/gu
// How search by meaning is said to have taken no part.
const WITHOUT_MEANING: Readonly<Record<Exclude<Legs["vector"], "ok" | "partial">, string>> = {
  off: "is off",
  timed_out: "timed out",
  failed: "failed"
}
const NOT_RECORDED: Readonly<Record<NonNullable<AnswerEnd["reason"]>, string>> = {
  nothing_found: "nothing in the sources matches the question",
  source_stale: "what was found has changed at its source since it was indexed",
  model_said_so: "the sources that were found do not answer the question",
  needs_deep_search: "the question needs a deeper search, which was not started this time",
  unsupported: "no line of the reply was supported by the sources it cited",
  deep_unavailable: "a deeper search was due, and only an OpenAI model for deep answers, with an OpenAI key, can run one so far",
  limit_reached: "the deeper search reached its limit of time, input or rounds before it had an answer",
  not_in_code: "the code of the repositories that are read does not answer the question"
}
const FAILED: Readonly<Record<NonNullable<AnswerEnd["error"]>, string>> = {
  not_configured: "no model is set up to answer, or its provider refused the key",
  rate_limited: "the model's provider is limiting requests: ask again in a moment",
  provider_error: "the model's provider failed",
  internal: "the core failed while it worked the answer out: its log names the error",
  interrupted: "the core stopped before the answer had ended"
}
// What is said of an answer whose lines do not tell how it ended.
const ENDED_AS: Readonly<Partial<Record<AnswerEnd["outcome"], string>>> = {
  partial: "partial: no line cites a source, only the screen, the meeting or general knowledge",
  conflicting: "conflicting: the sources disagree, and nothing says which of them holds",
  cancelled: "cancelled"
}
// A line's state as it is printed: `confirmed` is what a second model found, or the record for a line code composed, and the
// reason says which.
const CHECKED_AS: Readonly<Record<AnswerLine["state"], string>> = {
  checking: "checking",
  confirmed: "confirmed",
  not_confirmed: "not confirmed",
  withdrawn: "withdrawn"
}
// What is said under lines of which one is not confirmed: its words were checked, and it can still say what its source does not.
const NOT_CONFIRMED =
  "not confirmed: the check did not find that a line's sources say it, or could not be made: read each such line with its source"
// What is said under lines of which one was taken back after it was printed.
const WITHDRAWN = "withdrawn: the check found against a line printed above: disregard it"
// What is said after the name of a backup that was put in place of the database.
const RESTORED =
  "the database is as it was when that backup was taken; each source is swept again for what it deleted since, once Kuroko runs"
// Why the work that makes a first read searchable waits, which also leaves no time left to say.
const PAUSED: Readonly<Record<NonNullable<Preparing["held"]>, string>> = {
  over_cap: "paused: what the core did by itself in the last 24 hours reached the cap",
  unpriced_model: "paused: the core has no price for a model it uses",
  meeting: "paused until the meeting ends"
}
// What is said after the days of a stretch, of how its first day is known: nothing where the source recorded the change.
const BEGAN: Readonly<Record<Fact["basis"], string>> = {
  recorded: "",
  created: ", from when it was made",
  observed: ", first shown by a version of that day"
}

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
    `answer model: ${health.models.answer ? "set up" : "not set up"}`,
    `embedding model: ${health.models.embedding ? "set up" : "not set up"}`,
    `vectors: ${health.vectors.embedded} embedded, ${health.vectors.waiting} waiting`,
    `event-loop delay: p50 ${p50.toFixed(1)} ms, p99 ${p99.toFixed(1)} ms`,
    `background jobs: ${pending} waiting, ${running} running, ${failed} failed`,
    `speech-to-text: ${health.sttProvider ?? "not set up"}`,
    `session: ${health.session}`,
    backupsLine(health.backups),
    ...(accounts.length === 0 ? ["sources: none"] : ["sources:", ...accounts.flatMap(accountLines).map((line) => `  ${line}`)])
  ])
}

/** Each check of the doctor on a line of its own: its status, id and code, each column as wide as its widest value, then its fields. */
export function describeChecks(checks: DoctorCheck[]): string {
  const widest = (column: (check: DoctorCheck) => string): number => Math.max(...checks.map((check) => column(check).length))
  const [statusWidth, idWidth, codeWidth] = [widest(({ status }) => status), widest(({ id }) => id), widest(({ code }) => code)]
  return lines(
    checks.map(({ status, id, code, fields }) => {
      // The protocol holds an id, a code and a field's name to plain forms; a field's text can be any text.
      const named = Object.entries(fields).map(([name, value]) => `${name}=${printable(String(value))}`)
      const columns = [status.padEnd(statusWidth), id.padEnd(idWidth)]
      // The code is padded only when fields follow it, so that no line ends in blanks.
      return [...columns, ...(named.length === 0 ? [code] : [code.padEnd(codeWidth), named.join(" ")])].join("  ")
    })
  )
}

/** Each connected account with what it holds, and under it each of its streams with how its last runs went. */
export function describeSources(accounts: Account[]): string {
  return lines(accounts.length === 0 ? ["no sources are connected"] : accounts.flatMap(accountLines))
}

/**
 * The account `sources connect` made, and whether the core was handed its credential: if not, each variable that held none.
 * An account whose source keeps no secret has none to hand over.
 */
export function describeConnected(accountId: string, source: string, notSet: string[]): string {
  const check = "check it with `kuroko sources check`"
  const handed = keepsNoSecret(source) ? `it needs no credential: ${check}` : `the core holds its credential until it stops: ${check}`
  const missing = `no credential was handed over: ${notSet.join(", ")} ${notSet.length === 1 ? "is" : "are"} not set`
  return lines([`connected account ${printable(accountId)}`, notSet.length === 0 ? handed : missing])
}

/**
 * What a check of an account's credential came to: when it ended, who the credential acts as and what the source's last
 * answer offers to read, and beside them what is wrong, if anything is. `stale` says that the check asked for stored nothing.
 */
export function describeCheck(account: Account, stale: boolean): { text: string; problem?: string } {
  const { accountId, identity, check } = account
  const made = stale || check === null ? "not checked" : `checked at ${check.at}`
  const actsAs = identity === null ? "not said" : `${printable(identity.name)} (${printable(identity.ref)})`
  const offered = (check?.answer?.containers ?? []).map(({ id, name, visibility }) => {
    return `  can read: ${printable(id)} ${printable(JSON.stringify(name))}, ${visibility}`
  })
  return { text: lines([`${printable(accountId)}: ${made}`, `  acts as: ${actsAs}`, ...offered]), problem: checkProblem(account, stale) }
}

/** Each hit by rank with its title, source, date and the legs that found it, and under it the stretch of text that matched. */
export function describeSearch({ hits, legs }: Search): string {
  const found = hits.flatMap(({ title, source, ts, snippet, legs: foundBy }, index) => {
    const rank = `${index + 1}. `
    return [
      `${rank}${printable(title)} (${printable(source)}, ${ts.slice(0, 10)}) [${foundBy.join(", ")}]`,
      `${" ".repeat(rank.length)}${printable(snippet)}`
    ]
  })
  // Said every time, so that a list from keyword search alone is never taken for all there is to find.
  return lines([...(hits.length === 0 ? ["no hits"] : found), describeLegs(legs)])
}

/** The question an answer is for, when the core took it from a meeting: printed above the answer's lines. */
export function describeQuestion(question: string): string {
  return lines([`question: ${printable(question)}`])
}

/** A line of an answer as it is printed: a bullet under its dash, and after the text the numbers of the sources it rests on. */
export function describeAnswerLine({ kind, text, citations, screenOnly, meeting, general }: AnswerLine): string {
  const others = [...(screenOnly ? ["[screen]"] : []), ...(meeting ? ["[meeting]"] : []), ...(general ? ["[general]"] : [])]
  const marks = [...citations.map((n) => `[${n}]`), ...others].join("")
  return lines([`${kind === "bullet" ? "- " : ""}${printable(text)} ${marks}`])
}

/**
 * What is printed once an answer has ended, after its lines: how it ended where they do not tell, why nothing is recorded, what
 * the check of each line came to, each source by its number, a search that went without meaning or with it in part, and how long it took.
 */
export function describeAnswerEnd({ outcome, reason, timings, legs }: AnswerEnd, citations: AnswerCitation[], shown: AnswerLine[]): string {
  const ended = reason === undefined ? ENDED_AS[outcome] : `not recorded: ${NOT_RECORDED[reason]}`
  const checks = shown.map((line) => `  line ${line.n}: ${CHECKED_AS[line.state]}${line.reason === null ? "" : ` (${line.reason})`}`)
  const sources = citations.map(({ n, title, source, ts, url }) => {
    return `  [${n}] ${printable(title)} (${printable(source)}, ${ts.slice(0, 10)})${url === null ? "" : ` ${printable(url)}`}`
  })
  const took = [
    ...(timings.retrievalMs === null ? [] : [`search ${timings.retrievalMs} ms`]),
    ...(timings.firstTextMs === null ? [] : [`first text ${timings.firstTextMs} ms`]),
    ...(timings.firstLineMs === null ? [] : [`first line ${timings.firstLineMs} ms`]),
    ...(timings.firstConfirmedMs === null ? [] : [`first confirmed ${timings.firstConfirmedMs} ms`]),
    `total ${timings.totalMs} ms`
  ]
  return lines([
    ...(ended === undefined ? [] : [ended]),
    ...(checks.length === 0 ? [] : ["checks:", ...checks]),
    ...(shown.some((line) => line.state === "not_confirmed") ? [NOT_CONFIRMED] : []),
    ...(shown.some((line) => line.state === "withdrawn") ? [WITHDRAWN] : []),
    ...(sources.length === 0 ? [] : ["sources:", ...sources]),
    // Said whenever search by meaning took no part or reached only some chunks: the answer may have missed what it would find.
    ...(legs === null || legs.vector === "ok" ? [] : [describeLegs(legs)]),
    `timings: ${took.join(", ")}`
  ])
}

/** What to tell of an answer that failed: what failed and, where no model is set up, the keys that are not set. */
export function describeAnswerFailure(error: NonNullable<AnswerEnd["error"]>, keysNotSet: string[]): string {
  const keys = error === "not_configured" && keysNotSet.length > 0 ? `; not set: ${keysNotSet.join(", ")}` : ""
  return `the answer failed: ${FAILED[error]}${keys}`
}

/**
 * What the fact timeline holds of the thing a name names: under each property its values, oldest first, each with the days it
 * held. Of `key`, the name that was asked for, it says so where that names no one thing.
 */
export function describeFacts(key: string, { subject, facts }: Facts): string {
  if (subject === null) return lines([`not recorded: ${printable(JSON.stringify(key))} names no one issue or pull request`])
  const { label, type, source } = subject
  const named = `${printable(label)}: ${type.replaceAll("_", " ")}, ${printable(source)}`
  if (facts.length === 0) return lines([named, "  not recorded: the timeline holds no fact of it"])
  const held = facts.flatMap(({ predicate, history }) => {
    return [`${printable(predicate.replaceAll("_", " "))}:`, ...history.toReversed().map(factLine)]
  })
  return lines([named, ...held])
}

/**
 * What the model calls used, a line for each day and role with its calls, tokens and cost, and after them what the
 * speech-to-text streams came to, a line for each day and provider with its streams, audio sent, time open and cost.
 */
export function describeUsage({ usage, speech }: Usage): string {
  const rows = usage.map(({ day, role, calls, inputTokens, cachedTokens, outputTokens, costUsd }) => {
    const tokens = `${inputTokens} tokens in, ${cachedTokens} of them cached, ${outputTokens} out`
    return `${day}  ${printable(role)}: ${counted(calls, "call")}, ${tokens}, ${describeCost(costUsd)}`
  })
  const streamed = speech.map(({ day, provider, streams, openMs, audioMs, costUsd }) => {
    const lengths = `${elapsed(audioMs)} of audio sent, ${elapsed(openMs)} open`
    return `${day}  speech-to-text (${printable(provider)}): ${counted(streams, "stream")}, ${lengths}, ${describeCost(costUsd)}`
  })
  return lines([...(usage.length === 0 ? ["no model call is recorded"] : rows), ...streamed])
}

/** What an account holds after a load, and how many events the load left for a later one. */
export function describeSeed({ accountId, streams, events, chunks, heldBack }: Seeded): string {
  const holds = [counted(streams, "stream"), counted(events, "event"), counted(chunks, "chunk")].join(", ")
  const left = `${counted(heldBack, "event")} ${heldBack === 1 ? "was" : "were"} left for a later seed`
  // Said with its reason: a file whose dates run past today loads another amount on another day.
  const later = heldBack === 0 ? [] : [`${left}: a stream is read up to its first event dated after now`]
  return lines([`seeded ${printable(accountId)}: ${holds}`, ...later])
}

/** What to tell of the items a load left out: those whose line is no event, and those whose event the log refused. */
export function describeRejected(rejected: number): string {
  return rejected === 1
    ? "1 item was left out, as no event or as one the log refused: correct its line and seed again"
    : `${rejected} items were left out, as no events or as ones the log refused: correct their lines and seed again`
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

/** What a rebuild of the timeline read and found, a line for the items and one for the keys. */
export function describeTimelineRebuild(rebuilt: TimelineRebuilt): string {
  const { items, itemsReplaced, itemsOwed, keysChangedByItems } = rebuilt
  const read = `read the records of ${counted(items, "item")} again: ${itemsReplaced} held other claims than the log gives`
  const anew = `, and ${wasOrWere(itemsReplaced)} read anew, which changed the facts of ${counted(keysChangedByItems, "key")}`
  const owed = `; ${counted(itemsOwed, "item")} waiting in the queue to be read ${wasOrWere(itemsOwed)} left to it`
  const { keys, keysRewritten, versionsRetracted, versionsInserted, versionsRelinked } = rebuilt
  const folded = `folded ${counted(keys, "key")} of the timeline again: ${keysRewritten} ${wasOrWere(keysRewritten)} not as believed`
  const versions = `${counted(versionsRetracted, "version")} retracted, ${versionsInserted} stored, ${versionsRelinked} linked again`
  const written = `, and ${wasOrWere(keysRewritten)} written again (${versions})`
  return lines([`${read}${itemsReplaced > 0 ? anew : ""}${itemsOwed > 0 ? owed : ""}`, `${folded}${keysRewritten > 0 ? written : ""}`])
}

/** What to tell of the items and keys a rebuild of the timeline could not read. */
export function describeNotRebuilt(failed: number): string {
  return failed === 1
    ? "1 item or key could not be read again and keeps what it had: the core's log names its error"
    : `${failed} items or keys could not be read again and keep what they had: the core's log names their errors`
}

/** Each setting on a line of its own. Its value is written as JSON, so a text shows its quotes, and its line breaks as their codes. */
export function describeSettings(settings: Settings): string {
  return lines(Object.entries(settings).map(([key, value]) => `${key}: ${printable(JSON.stringify(value))}`))
}

/** Each name a key can have on a line of its own, with whether a key is set under it. No key is printed: the core answers with none. */
export function describeSecrets(secrets: SecretStatus[]): string {
  return lines(secrets.map(({ name, set }) => `${name}: ${set ? "set" : "not set"}`))
}

/** Each meeting on a line of its own, newest first: its id, when it began, how it stands, what it holds and its title. */
export function describeMeetings(meetings: Meeting[]): string {
  return lines(meetings.length === 0 ? ["no meetings are kept"] : meetings.map(meetingLine))
}

/** A meeting on one line, and under it its lines in the order they were spoken, which is not always the order they were stored in. */
export function describeMeeting({ meeting, lines: stored }: MethodResult<"meetings.get">): string {
  const spoken = stored.toSorted((first, second) => first.startMs - second.startMs || first.seq - second.seq)
  return `${meetingLine(meeting)}\n${spoken.map(describeLine).join("")}`
}

/** A line of a meeting: when it began, who spoke and what was said. The channel is the speaker, and an echo is marked. */
export function describeLine({ channel, startMs, text, echo }: Line): string {
  const speaker = channel === "microphone" ? "you" : "them"
  return `  ${elapsed(startMs).padStart(5)}  ${speaker}${echo ? " (echo)" : ""}: ${printable(text)}\n`
}

/** How a replay ended: the meeting it made and what that held, and that it is gone again unless it was to be kept. */
export function describeReplay({ meetingId, lines: stored }: MethodResult<"session.finish">, kept: boolean): string {
  const held = `meeting ${printable(meetingId)}: ${counted(stored, "line")}`
  return `${held} ${kept ? "stored" : "heard, and erased with the meeting: replay with --keep to keep them"}\n`
}

/** Which backup was put in place of the database, and what becomes of what the sources deleted since it was taken. */
export function describeRestored(backup: string): string {
  return `restored ${printable(backup)}: ${RESTORED}\n`
}

/** "1 event", "2 events". */
export function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

/** The verb that agrees with the count before it: "was" after 1, "were" after any other. */
function wasOrWere(count: number): string {
  return count === 1 ? "was" : "were"
}

/** What is wrong with a check, fit to print: undefined for one the source answered, and found nothing wrong with. */
function checkProblem({ source, check, secrets }: Account, stale: boolean): string | undefined {
  if (stale || check === null) {
    // A check that is made with a secret missing stores nothing: of one that stored nothing, that is the first thing to tell.
    const notHeld = secrets.filter(({ held }) => !held).map(({ slot }) => printable(slot))
    const why = notHeld.length === 0 ? "nothing was stored of it" : `no credential is held for ${notHeld.join(", ")}`
    return `the check could not be made: ${why}`
  }
  if (check.error !== null) return `the check could not be made (${printable(check.error)})`
  if (check.answer?.problem === "auth_failed") return "the source refused the credential"
  if (check.answer?.problem !== "forbidden") return undefined
  // With no credential kept, the permission lacking is the core's own, such as macOS's leave to read a folder.
  const lacking = keepsNoSecret(source) ? "the core lacks a permission" : "the credential lacks a permission"
  const lacked = check.answer.missing.map((permission) => printable(permission)).join(", ")
  return lacked === "" ? lacking : `${lacking}: ${lacked}`
}

/** Whether a source keeps no secret, as a folder on this Mac: an account of it has no credential to speak of. */
function keepsNoSecret(source: string): boolean {
  return isSourceName(source) && SOURCE_SECRET_SLOTS[source].length === 0
}

function accountLines(account: Account): string[] {
  const { accountId, source, label, status, streams, events, chunks, failures, preparing } = account
  const holds = [counted(events, "event"), counted(chunks, "chunk"), counted(failures, "failure")].join(", ")
  const ready = preparing === null ? "" : preparingWords(preparing)
  return [
    `${printable(accountId)}: ${printable(source)} ${printable(JSON.stringify(label))}, ${status}, ${holds}${ready}`,
    ...streams.map(({ stream, lastOkAt, lastError, sweepHeld, sweepFailed, reading }) => {
      // A run reads a stream up to the moment it began, which for a made-up workspace can lie before the file's end.
      const read = `${lastOkAt === null ? "never read through" : `last read at ${lastOkAt}`}${reading === null ? "" : readingWords(reading)}`
      const failed = lastError === null ? "" : `, last run failed with ${printable(lastError)}`
      const swept = sweepFailed === null ? "" : `, last sweep failed with ${printable(sweepFailed.error)} at ${sweepFailed.at}`
      const held = sweepHeld === null ? "" : `, a sweep is held: ${sweepHeld.missing} of ${counted(sweepHeld.of, "item")} were not listed`
      return `  ${printable(stream)}: ${read}${failed}${swept}${held}`
    }),
    ...codeLines(account)
  ]
}

/** How the copy of each repository's code stands, by the name its last check gave it. */
function codeLines({ code, check }: Account): string[] {
  return code.map(({ container, committedAt, files, reading, error }) => {
    const name = check?.answer?.containers.find(({ id }) => id === container)?.name ?? container
    const held = committedAt === null ? "not read yet" : `${counted(files, "file")} as of ${committedAt}`
    const read = reading === null ? "" : `, reading ${reading.done} of ${counted(reading.total, "file")}`
    const failed = error === null ? "" : `, last read failed with ${printable(error)}`
    return `  code of ${printable(name)}: ${held}${read}${failed}`
  })
}

/** How far a stream's first read has got, and about how long it has left, as far as the core can tell. */
function readingWords({ fraction, leftMs }: NonNullable<Account["reading"]>): string {
  const share = fraction === null ? "" : `, ${Math.floor(fraction * 100)}% of it`
  const left = leftMs === null ? "" : `, about ${Math.max(1, Math.round(leftMs / 60_000))} min left`
  return `, first read under way${share}${left}`
}

/** How far the work that makes an account's first read searchable has got, and about how long it has left or why it waits. */
function preparingWords({ fraction, leftMs, held }: Preparing): string {
  const left = held !== null ? `, ${PAUSED[held]}` : leftMs === null ? "" : `, about ${Math.max(1, Math.round(leftMs / 60_000))} min left`
  return `, getting ready for search, ${Math.floor(fraction * 100)}% of it${left}`
}

/** A stretch on one line: its value, its days, how its first day is known, and what it is when it is no value the thing had. */
function factLine({ valueKind, text, category, validFrom, validTo, basis }: Fact): string {
  // A value the source gave no name is still a value: said so, and never printed as an empty name.
  const named = `${text === "" ? "no name on record" : printable(text)}${category === null ? "" : ` (${printable(category)})`}`
  const days = validTo === null ? `since ${validFrom.slice(0, 10)}` : `${validFrom.slice(0, 10)} to ${validTo.slice(0, 10)}`
  return `  ${valueKind === "none" ? "none" : named}: ${days}${BEGAN[basis]}`
}

/** When the newest backup was taken; that an erasure waits for a fresh one, and that the latest failed, only when so; the second folder. */
function backupsLine({ newestAt, owed, failed, secondFolder }: Health["backups"]): string {
  const owing = owed ? ", a fresh one owed after an erasure" : ""
  const failing = failed ? ", the latest rewrite or copy failed" : ""
  return `backups: newest ${newestAt ?? "none"}${owing}${failing}, second folder ${secondFolder}`
}

function meetingLine({ meetingId, title, startedAt, status, lines: stored }: Meeting): string {
  const began = `${startedAt.slice(0, 10)} ${startedAt.slice(11, 16)}`
  const named = title === null ? "no title" : printable(JSON.stringify(title))
  return `${printable(meetingId)}: ${began}, ${status}, ${counted(stored, "line")}, ${named}`
}

/** Milliseconds as minutes and seconds, such as "12:05": a moment of a meeting, or how long a stream lasted. */
function elapsed(ms: number): string {
  return `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`
}

function describeCost(costUsd: number | null): string {
  return costUsd === null ? "cost unknown" : `$${costUsd.toFixed(4)}`
}

function describeLegs(legs: Legs): string {
  if (legs.vector === "ok") return "keyword search and search by meaning"
  if (legs.vector === "partial") return "keyword search and search by meaning, which does not reach every chunk yet"
  return `keyword search only: search by meaning ${WITHOUT_MEANING[legs.vector]}`
}

function lines(text: string[]): string {
  return text.map((line) => `${line}\n`).join("")
}
