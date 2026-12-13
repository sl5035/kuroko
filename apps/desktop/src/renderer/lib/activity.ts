import type { MethodResult, SecretName, Settings } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { counted } from "./diagnostics"
import { dayInWords, timeOfDay } from "./meetings"
import { sourceKind } from "./sources"
import { durationInDigits, readingInWords, type ReadingCounts } from "./usage"

/** One entry of what was read from the memory, as the core lists it: an answer's reads, or reads that served none. */
type Read = MethodResult<"audit.reads">["reads"][number]
type Excerpt = Read["excerpts"][number]

/** What was sent to one provider, as the core counts it: the calls of one role, or the streams of one channel. */
type Calls = MethodResult<"audit.sends">["models"][number]
type Streams = MethodResult<"audit.sends">["speech"][number]

/** A provider a key can be saved for, as the settings name it: of language models, or of speech-to-text. */
type Provider = NonNullable<Settings["models.embedding"]>["provider"] | NonNullable<Settings["stt.provider"]>
/** A role the core counts model calls under: one the settings give a model, or the embedding model's. */
type CallRole = keyof Settings["models.roles"] | "embed"
/** The settings that can send a provider's requests to an address in place of its own. */
type Endpoints = Pick<Settings, "models.endpoints" | "stt.endpoints">

/** An excerpt that is still there, as its source and its title now. */
interface KeptExcerpt {
  source: string
  title: string
}

/** One entry of what was read from the memory, in words: a row of Activity, which opens to the excerpts it read. */
export interface ReadRow {
  /** When its first excerpt was read: the day, then the time of day. */
  when: string
  /** The part of Kuroko that read, in words, or by the name it records itself under where this window has no words for it. */
  who: string
  /** What it read for: the question of the answer it served, an answer since deleted, or no answer named. */
  why: string
  /** How many excerpts it read, and from where. */
  count: string
  /** Each excerpt once, in the order first read: its source and its title now, or that it was deleted since. */
  excerpts: string[]
}

/** One provider and kind of thing sent from this Mac, in words: a row of Activity. */
export interface SentRow {
  /** The provider it went to, in words, or by the core's name for one this window has no words for. */
  to: string
  /** What was sent, or that nothing was, to a provider whose key is saved. */
  what: string
  /** How many calls, with how many of them failed, or how many streams; null where nothing was sent. */
  count: string | null
  /** When the last was sent; null where nothing was sent. */
  last: string | null
  /**
   * That streams were also sent names to listen for, how far the reading for search has come, and where the settings now send the
   * provider's requests in its stead.
   */
  note: string | null
}

// The parts of Kuroko that record what they read, by the name each records itself under: another is shown by that name.
const READER_WORDS: Readonly<Record<string, string>> = {
  answer: t("An answer"),
  "dev.checkLine": t("A line checked from the command line")
}

// The source the core names a meeting's lines by: Sources does not list it, and the meetings have a section of their own.
const MEETINGS_SOURCE = "meeting"

// A line for each provider the settings name, which the compiler asks for, in the order Keys lists them: its name, its
// key, and the setting that can send its requests to another address.
const PROVIDERS: Record<Provider, { name: string; key: SecretName; endpoints: keyof Endpoints }> = {
  openai: { name: t("OpenAI"), key: "openai.apiKey", endpoints: "models.endpoints" },
  anthropic: { name: t("Anthropic"), key: "anthropic.apiKey", endpoints: "models.endpoints" },
  assemblyai: { name: t("AssemblyAI"), key: "assemblyai.apiKey", endpoints: "stt.endpoints" },
  deepgram: { name: t("Deepgram"), key: "deepgram.apiKey", endpoints: "stt.endpoints" }
}

// What a call of each role carries, which the compiler asks for: a role it has no words for is shown by the core's name.
const CALL_WORDS: Record<CallRole, string> = {
  "answer.fast": t(
    "Questions to answer, with numbered excerpts from your sources, your notes, a meeting's last lines when asked in one, the meeting's brief when it is matched to an event of your Google calendar while the brief is on, and a picture of your screen when you asked about it"
  ),
  "answer.deep": t(
    "Questions for a deeper answer, with numbered excerpts from your sources, your notes, a meeting's last lines when asked in one, and a picture of your screen when you asked about it"
  ),
  classify: t("Lines of answers, with their excerpts, to check them, and lines of meetings, to tell a question"),
  extract: t("Excerpts of what people write and say, to list what each settles for search"),
  embed: t("The text of your sources' items and meetings, and questions, to search by meaning")
}

// A meeting's audio by its channel, which the compiler asks for: the channel is the speaker.
const AUDIO_WORDS: Record<Streams["channel"], (duration: string) => string> = {
  microphone: (duration) => t("Meeting audio from your microphone: {duration}", { duration }),
  system: (duration) => t("Meeting audio from the other side: {duration}", { duration })
}

function isKept(excerpt: Excerpt): excerpt is KeptExcerpt {
  return excerpt.source !== null && excerpt.title !== null
}

/** A source as the Sources section names it, the meetings by their section's name, and any other as the core names it. */
function sourceInWords(source: string): string {
  if (source === MEETINGS_SOURCE) return t("Meetings")
  return sourceKind(source)?.name ?? source
}

function readerInWords(actor: string): string {
  return Object.hasOwn(READER_WORDS, actor) ? READER_WORDS[actor] : actor
}

function purposeInWords({ purposeRef, question }: Pick<Read, "purposeRef" | "question">): string {
  if (question !== null) return t("“{question}”", { question })
  return purposeRef === null ? t("No answer named") : t("An answer since deleted")
}

/**
 * How many excerpts an entry read and from where: by source in the order first read, then those deleted since, then
 * the reads of an excerpt read before, so that the parts add up to the reads.
 */
function countInWords({ reads, excerpts }: Pick<Read, "reads" | "excerpts">): string {
  const bySource = new Map<string, number>()
  for (const { source } of excerpts.filter(isKept)) bySource.set(source, (bySource.get(source) ?? 0) + 1)
  const gone = excerpts.filter((excerpt) => !isKept(excerpt)).length
  const again = reads - excerpts.length
  const parts = [
    ...[...bySource].map(([source, count]) => t("{count} from {source}", { count: counted(count), source: sourceInWords(source) })),
    ...(gone > 0 ? [t("{count} since deleted", { count: counted(gone) })] : []),
    ...(again > 0 ? [t("{count} read again", { count: counted(again) })] : [])
  ].join(", ")
  return reads === 1 ? t("1 excerpt: {parts}", { parts }) : t("{count} excerpts: {parts}", { count: counted(reads), parts })
}

function excerptInWords(excerpt: Excerpt): string {
  return isKept(excerpt) ? t("{source}: {title}", { source: sourceInWords(excerpt.source), title: excerpt.title }) : t("Deleted since")
}

/** A row for each entry, in the order the core lists them, newest first: each time by this Mac's clock, as seen from `now`. */
export function readRows(reads: MethodResult<"audit.reads">["reads"], now: Date): ReadRow[] {
  return reads.map((read) => ({
    when: t("{day}, {time}", { day: dayInWords(new Date(read.at), now), time: timeOfDay(read.at) }),
    who: readerInWords(read.actor),
    why: purposeInWords(read),
    count: countInWords(read),
    excerpts: read.excerpts.map(excerptInWords)
  }))
}

function isProvider(provider: string): provider is Provider {
  return Object.hasOwn(PROVIDERS, provider)
}

function isCallRole(role: string): role is CallRole {
  return Object.hasOwn(CALL_WORDS, role)
}

function providerInWords(provider: string): string {
  return isProvider(provider) ? PROVIDERS[provider].name : provider
}

function callsInWords({ calls, failed }: Calls): string {
  if (calls === 1) return failed === 0 ? t("1 call") : t("1 call, which failed")
  const count = counted(calls)
  return failed === 0 ? t("{count} calls", { count }) : t("{count} calls, {failed} of them failed", { count, failed: counted(failed) })
}

function streamsInWords(streams: number): string {
  return streams === 1 ? t("1 stream") : t("{count} streams", { count: counted(streams) })
}

function lastInWords(lastAt: string, now: Date): string {
  return t("Last sent: {day}, {time}", { day: dayInWords(new Date(lastAt), now), time: timeOfDay(lastAt) })
}

function keytermsNote(keyterms: number): string | null {
  if (keyterms === 0) return null
  if (keyterms === 1) return t("1 of these streams was also sent names to listen for, from your own terms and your sources.")
  return t("{count} of these streams were also sent names to listen for, from your own terms and your sources.", {
    count: counted(keyterms)
  })
}

/** That the settings now send a provider's requests to an address of their own, named by its host alone; null where they do not. */
function addressNote(provider: string, endpoints: Readonly<Record<string, string | undefined>>, counted: boolean): string | null {
  const address = Object.hasOwn(endpoints, provider) ? endpoints[provider] : undefined
  if (address === undefined) return null
  const words = { host: new URL(address).host, provider: providerInWords(provider) }
  // The core records no address with a call or a stream, and the settings may have named another when those of a row went.
  return counted
    ? t(
        "Kuroko's settings now send its requests to {host}, not to {provider}'s own address. Those counted here may have gone to either.",
        words
      )
    : t("Kuroko's settings now send its requests to {host}, not to {provider}'s own address.", words)
}

/** Notes as one, each a sentence of its own; null where there is none. */
function together(...notes: Array<string | null>): string | null {
  const said = notes.filter((note) => note !== null)
  return said.length === 0 ? null : said.join(" ")
}

/**
 * A row for each provider and kind of thing sent, then one for each provider with a saved key that was sent nothing, so
 * that every provider that can be sent anything is listed. Each time is read by this Mac's clock, as seen from `now`. The
 * row of what was sent to be read for search says how far that reading has come, once `reading` is known.
 */
export function sentRows(
  sends: MethodResult<"audit.sends">,
  keys: MethodResult<"secrets.status">["secrets"],
  settings: Endpoints,
  now: Date,
  reading: ReadingCounts | null
): SentRow[] {
  const calls = sends.models.map((sent) => ({
    to: providerInWords(sent.provider),
    what: isCallRole(sent.role) ? CALL_WORDS[sent.role] : sent.role,
    count: callsInWords(sent),
    last: lastInWords(sent.lastAt, now),
    note: together(
      sent.role === "extract" && reading !== null ? readingInWords(reading) : null,
      addressNote(sent.provider, settings["models.endpoints"], true)
    )
  }))
  const streams = sends.speech.map((sent) => ({
    to: providerInWords(sent.provider),
    what: AUDIO_WORDS[sent.channel](durationInDigits(sent.audioMs)),
    count: streamsInWords(sent.streams),
    last: lastInWords(sent.lastAt, now),
    note: together(keytermsNote(sent.keyterms), addressNote(sent.provider, settings["stt.endpoints"], true))
  }))
  const held = new Set(keys.filter(({ set }) => set).map(({ name }) => name))
  const sentTo = new Set([...sends.models, ...sends.speech].map(({ provider }) => provider))
  const unused = Object.keys(PROVIDERS)
    .filter(isProvider)
    .filter((provider) => held.has(PROVIDERS[provider].key) && !sentTo.has(provider))
  const nothing = unused.map((provider) => ({
    to: PROVIDERS[provider].name,
    what: t("Nothing sent in the last seven days."),
    count: null,
    last: null,
    note: addressNote(provider, settings[PROVIDERS[provider].endpoints], false)
  }))
  return [...calls, ...streams, ...nothing]
}
