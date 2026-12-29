import type { MethodParams, MethodResult, SourceName, SourceSecretSlot } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import type { CoreFailure, GoogleConnectReply, GoogleSignInFailure, SourceCredentialReply, SourceSecrets, WindowMethod } from "@shared/ipc"
import { counted } from "./diagnostics"
import { dayInWords, timeOfDay } from "./meetings"
import { failureInWords } from "./unread"

/** A connected source as the core lists it. */
export type Source = MethodResult<"sources.list">["accounts"][number]

/** One stream of a source as the core lists it. */
export type SourceStream = Source["streams"][number]

// A line for each state the protocol has, which the compiler asks for: a window takes no list from the protocol's code.
const STATE_WORDS: Record<Source["status"], string> = {
  connected: t("Connected"),
  paused: t("Paused"),
  error: t("Failing")
}

/** A source's state, in a word. */
export function sourceStateInWords(status: Source["status"]): string {
  return STATE_WORDS[status]
}

const inEvents = (count: number): string => (count === 1 ? t("1 event") : t("{count} events", { count: counted(count) }))
const inChunks = (count: number): string => (count === 1 ? t("1 chunk") : t("{count} chunks", { count: counted(count) }))

/** What a source holds, in words: the events read from it, and the chunks of text cut from them. */
export function holdingsInWords({ events, chunks }: Pick<Source, "events" | "chunks">): string {
  return t("{events} · {chunks}", { events: inEvents(events), chunks: inChunks(chunks) })
}

/** How many items of a source could not be read, in words; null when every item was. */
export function failuresInWords(failures: number): string | null {
  if (failures === 0) return null
  return failures === 1 ? t("1 item could not be read") : t("{count} items could not be read", { count: counted(failures) })
}

/** When a run last read a stream through to its end, by this Mac's clock, or that none has yet. */
export function lastReadInWords(lastOkAt: string | null, now: Date): string {
  if (lastOkAt === null) return t("Not read through yet")
  return t("{day}, {time}", { day: dayInWords(new Date(lastOkAt), now), time: timeOfDay(lastOkAt) })
}

/** That a stream's last run failed, with the code the core gives for why or what to do about it; null when it did not fail. */
export function runFailureInWords(lastError: string | null): string | null {
  // A folder too large to read whole fails so at every run: reading it again does not help, adding it again in parts does.
  if (lastError === "too_many_files") {
    return t("The folder holds more than 50,000 files to read. Remove it and add it again to choose its folders one by one.")
  }
  return lastError === null ? null : t("The last run failed ({code})", { code: lastError })
}

/** That a stream's last comparison with its source was given up, with the core's code for why; null when none was since one ended. */
export function sweepFailureInWords(sweepFailed: SourceStream["sweepFailed"]): string | null {
  if (sweepFailed === null) return null
  return t("The last look for deleted items failed ({code}): what was deleted at the source may still show here", {
    code: sweepFailed.error
  })
}

// A word for each slot of one source's secrets. The condition has it worked out source by source: without it the kind of
// whichever source would have to name every slot of every source, and no source's own kind would be one.
type SecretWords<S extends SourceName> = S extends SourceName ? { [K in SourceSecretSlot<S>]: string } : never

/** What the panel says of one kind of source, and of each secret an account of it holds. */
export interface SourceKind<S extends SourceName = SourceName> {
  /** The source's name as its maker writes it. */
  name: string
  /** Whether the panel offers to add an account of it: a source for development is connected from the command line. */
  offered: boolean
  /** Whether a sign-in in the browser makes an account of it with its grant: nothing sets one up, and no credential replaces its own. */
  signsIn: boolean
  /** What an account of it is set to read, in the plural: its teams, its repositories. */
  containers: string
  /** What each secret is called where it is made, by its slot, as it reads after "Paste the". */
  secrets: SecretWords<S>
  /** What to make at the source for Kuroko, in a sentence: a credential that can only read, and what it has to reach. */
  credential: string
  /**
   * What the user is told before an account of it is added, and the words of the box they tick to agree; none where no
   * consent is asked.
   */
  notice?: { text: string; agreement: string }
  /** Whether an account of it can be set to read only what is newer than a time: a folder is read whole. */
  since: boolean
  /** How many days back a read of it reaches at most, whatever time it is set to read from; none where that time alone bounds it. */
  reachDays?: number
}

// A line for each source the protocol has, which the compiler asks for: a window takes no list from the protocol's code.
const SOURCE_KINDS: { [S in SourceName]: SourceKind<S> } = {
  fixture: {
    name: t("Fixture"),
    offered: false,
    signsIn: false,
    containers: t("streams"),
    secrets: { token: t("token") },
    credential: t("Any text will do: this source reads a folder of made-up events and asks no service."),
    since: true
  },
  linear: {
    name: t("Linear"),
    offered: true,
    signsIn: false,
    containers: t("teams"),
    secrets: { apiKey: t("personal API key") },
    credential: t("Make a personal API key in Linear that can only read, for the teams Kuroko may read."),
    since: true
  },
  github: {
    name: t("GitHub"),
    offered: true,
    signsIn: false,
    containers: t("repositories"),
    secrets: { token: t("fine-grained personal access token") },
    credential: t(
      "Make a fine-grained personal access token for one owner, with Issues, Pull requests and Metadata set to read-only, and Contents too if Kuroko is to answer from the code."
    ),
    since: true
  },
  slack: {
    name: t("Slack"),
    offered: true,
    signsIn: false,
    containers: t("conversations"),
    secrets: { userToken: t("User OAuth Token") },
    credential: t("Create your own Slack app from Kuroko's manifest, install it, and paste its User OAuth Token, which starts xoxp-."),
    since: true,
    reachDays: 90
  },
  google: {
    name: t("Google"),
    offered: true,
    signsIn: true,
    containers: t("calendars"),
    secrets: { clientId: t("client ID"), clientSecret: t("client secret"), refreshToken: t("refresh token") },
    credential: t(
      "Make a Desktop app client in a Google Cloud project of your own, as the set-up page shows, and keep its JSON file somewhere private."
    ),
    since: true
  },
  notion: {
    name: t("Notion"),
    offered: true,
    signsIn: false,
    containers: t("pages"),
    secrets: { token: t("Notion token") },
    credential: t(
      "Make a personal access token in Notion or, as a workspace owner, an internal connection with Read content and Read user information without email addresses, shared with the pages Kuroko may read."
    ),
    notice: {
      text: t(
        "Kuroko copies to this Mac the text of the pages you choose and of every page under them, the names and email addresses of the people they name, and the titles of the pages at the top of what the token can see, so that you can choose. It keeps them until you remove this source. It sends that text to the model that serves Reading for search, excerpt by excerpt, to list what each settles, that text with the sentences listed to your embedding provider, and excerpts of it to your answer model, and to the model that checks its lines, when you ask. It sends Notion read requests and nothing else: a personal access token could also write, so Kuroko's code allows eight kinds of read and no other request. Notion's developer terms ask Kuroko for your consent before it collects any of this."
      ),
      agreement: t("I agree that Kuroko reads, keeps and sends what this notice describes.")
    },
    since: true
  },
  localfs: {
    name: t("A folder"),
    offered: true,
    signsIn: false,
    containers: t("folders"),
    secrets: {},
    credential: t("Choose a folder on this Mac: Kuroko reads the Markdown, text and PDF files in it and in the folders inside it."),
    since: false
  }
}

function isSourceName(source: string): source is SourceName {
  return Object.hasOwn(SOURCE_KINDS, source)
}

/** What the panel says of a source by its name, or nothing for a source this build has no connector for. */
export function sourceKind(source: string): SourceKind | undefined {
  return isSourceName(source) ? SOURCE_KINDS[source] : undefined
}

/** Whether an account of a source is made by a sign-in, with its grant. */
function signsIn(source: string): boolean {
  return sourceKind(source)?.signsIn === true
}

/** The sources the panel offers to add an account of, in the protocol's order. */
export function offeredSources(): SourceName[] {
  return Object.keys(SOURCE_KINDS)
    .filter(isSourceName)
    .filter((source) => SOURCE_KINDS[source].offered)
}

/** Whether a source keeps no secret: a folder on this Mac, which the shell's own dialog chooses and whose check looks at the folder. */
export function isFolderSource(source: string): boolean {
  return isSourceName(source) && Object.keys(SOURCE_KINDS[source].secrets).length === 0
}

/** How an account stands, in a word: what is still to do for one that reads nothing yet, else what was asked of it. */
export function accountStateInWords({
  source,
  managed,
  configured,
  status
}: Pick<Source, "source" | "managed" | "configured" | "status">): string {
  // Nothing sets up an account a sign-in made: no choice is left to make for it.
  return managed && !configured && !signsIn(source) ? t("Finish setting up") : STATE_WORDS[status]
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** How many days after `now`'s day a moment's day lies, by this Mac's clock: 0 for today, 1 for tomorrow, less for a day past. */
function daysAhead(moment: Date, now: Date): number {
  const startOfDay = (day: Date): number => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime()
  // Rounded: a day on which the clocks change is an hour shorter or longer.
  return Math.round((startOfDay(moment) - startOfDay(now)) / DAY_MS)
}

/** A day as it reads inside a sentence, by this Mac's clock: the month and the day, and the year of a day of another year. */
function dateInWords(moment: Date, now: Date): string {
  const year = moment.getFullYear() === now.getFullYear() ? {} : ({ year: "numeric" } as const)
  return moment.toLocaleDateString("en-US", { month: "long", day: "numeric", ...year })
}

/** What a row says of an account's credential, and whether something is wrong with it. */
export interface CredentialWords {
  words: string
  wrong: boolean
}

/** When the credential stops working, as the source said at the last check that passed. */
function expiryInWords(expiresAt: Date, now: Date): CredentialWords {
  const date = dateInWords(expiresAt, now)
  // Only a check knows whether it has stopped: a time that has come is a reason to check, and no refusal.
  if (expiresAt.getTime() <= now.getTime()) {
    return {
      words: t("The credential was to stop working on {date}. Check it, and replace it if the source refuses it.", { date }),
      wrong: true
    }
  }
  const days = daysAhead(expiresAt, now)
  if (days === 0) return { words: t("The credential stops working today."), wrong: false }
  if (days === 1) return { words: t("The credential stops working tomorrow."), wrong: false }
  return { words: t("The credential stops working on {date}.", { date }), wrong: false }
}

/** What the check of an account that reads a folder found that the user should know; null when it passed. */
function folderCheckInWords({ checking, check }: Pick<Source, "checking" | "check">): CredentialWords | null {
  if (checking) return { words: t("Checking the folder…"), wrong: false }
  if (check === null) return { words: t("The folder has not been checked yet."), wrong: false }
  // The last check speaks first: the answer kept beside one that failed is older, and a folder Kuroko may not read can be gone since.
  if (check.error === "unavailable") {
    return { words: t("Kuroko cannot find the folder. If it is on a disk, connect the disk."), wrong: true }
  }
  if (check.error === "stream_gone") {
    return { words: t("The folder at that place is not the one you added. Remove it and add it again."), wrong: true }
  }
  if (check.error !== null) {
    return { words: t("The last check could not be made ({code}). Check again in a moment.", { code: check.error }), wrong: true }
  }
  if (check.answer?.problem !== "forbidden") return null
  return {
    words: t(
      "Kuroko may not read this folder. Allow it under System Settings → Privacy & Security → Files & Folders, then press Check the folder."
    ),
    wrong: true
  }
}

/**
 * What the account's check says of its credential, or of the folder it reads, that the user should know; null when it passed
 * and nothing is to say.
 */
export function credentialInWords(source: Source, now: Date): CredentialWords | null {
  const { managed, configured, checking, check, secrets, candidate } = source
  // No credential takes the place of the grant a sign-in made the account with: a new grant comes with the account connected again.
  const signedIn = signsIn(source.source)
  if (managed && isFolderSource(source.source)) return folderCheckInWords(source)
  if (candidate?.state === "checking") {
    // The listing cannot tell a check that will be tried again from one that failed for good, and pressing the check is right in both.
    // Not a warning: the account goes on working with the credential it had.
    return checking
      ? { words: t("Checking the new credential…"), wrong: false }
      : { words: t("The new credential has not been checked yet. Press Check the credential to check it now."), wrong: false }
  }
  if (checking) return { words: t("Checking the credential…"), wrong: false }
  if (secrets.some(({ held }) => !held)) {
    // An account that is being connected is listed before its credential is sealed: only one that was used before has lost it.
    return check !== null || configured
      ? {
          words: signedIn
            ? t(
                "Kuroko holds no credential for this account right now. If your keychain is locked, unlock it and start Kuroko again. Otherwise remove this account, then connect Google again."
              )
            : t(
                "Kuroko holds no credential for this account right now. If your keychain is locked, unlock it and start Kuroko again. Otherwise replace the credential."
              ),
          wrong: true
        }
      : {
          words: signedIn
            ? t(
                "Kuroko does not hold this account's credential yet. If that does not change in a moment, remove this account, then connect Google again."
              )
            : t("Kuroko does not hold this account's credential yet. If that does not change in a moment, replace the credential."),
          wrong: false
        }
  }
  if (check === null) return managed ? { words: t("The credential has not been checked yet."), wrong: false } : null
  if (check.error === "other_identity") {
    const words = signedIn
      ? t("The saved credential now acts as someone else than this account does. Remove this account, then connect Google again.")
      : t("The saved credential now acts as someone else than this account does. Replace it.")
    return { words, wrong: true }
  }
  if (check.answer?.problem === "auth_failed") {
    const words = signedIn
      ? t(
          "Credential refused: Google did not accept it at the last check. Remove this account, then connect Google again. If its client went unused for six months, Google deleted it: make a new one first, as the set-up page shows."
        )
      : t("Credential refused: the source did not accept it at the last check. Replace the credential.")
    return { words, wrong: true }
  }
  // Of what the sign-in asks Google for, only the view of the calendar's events is a box the user can untick.
  if (check.answer?.problem === "forbidden" && signedIn) {
    return {
      words: t(
        "The credential may not see your calendar's events: their box was left unticked when you allowed Kuroko. Remove this account, then connect Google again with that box ticked."
      ),
      wrong: true
    }
  }
  if (check.answer?.problem === "forbidden") {
    const { missing } = check.answer
    return {
      words:
        missing.length > 0
          ? t("The credential lacks a permission Kuroko needs: {missing}. Add it at the source, then check again.", {
              missing: missing.join(", ")
            })
          : t("The credential may not read what Kuroko needs. Give it read access at the source, then check again."),
      wrong: true
    }
  }
  if (check.error !== null) {
    return { words: t("The last check could not be made ({code}). Check again in a moment.", { code: check.error }), wrong: true }
  }
  const expiresAt = check.answer?.expiresAt ?? null
  return expiresAt === null ? null : expiryInWords(new Date(expiresAt), now)
}

/** Whether an account's word is drawn as a success: it reads, or a sign-in made it, and nothing is wrong with its credential. */
export function accountIsWell(source: Source, now: Date): boolean {
  return (
    source.managed &&
    (source.configured || signsIn(source.source)) &&
    source.status === "connected" &&
    credentialInWords(source, now)?.wrong !== true
  )
}

/** Why the core kept an account's old credential when a new one was offered, by the code of its check of the new one. */
function refusalInWords(code: string): string {
  switch (code) {
    case "other_identity":
      return t("The new credential acts as someone else than this account does, so Kuroko kept the old one.")
    case "auth_failed":
      return t("The source did not accept the new credential, so Kuroko kept the old one.")
    case "forbidden":
      return t("The new credential may not read what Kuroko needs, so Kuroko kept the old one.")
    default:
      return t("The new credential could not be checked ({code}), so Kuroko kept the old one. Try again in a moment.", { code })
  }
}

/** What a row says of the credential last offered in place of the account's own, when the core did not take it; null otherwise. */
export function candidateInWords({ candidate }: Pick<Source, "candidate">): string | null {
  return candidate?.state === "refused" ? refusalInWords(candidate.problem ?? "refused") : null
}

/** What a row can ask of its account. */
export type AccountControl = "check" | "pause" | "resume" | "readAgain" | "confirmSweep" | "choose" | "replace" | "remove"

/** The core's method that each control of a row which asks the core sends, with the account's id and nothing more. */
export const CONTROL_METHODS = {
  check: "sources.check",
  pause: "sources.pause",
  resume: "sources.resume",
  readAgain: "sources.syncNow"
} as const satisfies Partial<Record<AccountControl, WindowMethod>>

/** What a row draws for an account the core runs, beside its words. */
export interface AccountControls {
  /** The row's buttons in their order, each off for as long as what it asks for is under way or would be refused. */
  buttons: Array<{ control: AccountControl; off: boolean }>
  /** Whether the form that chooses what to read is there without being asked for: the credential passed and nothing is read yet. */
  choosing: boolean
}

/** The controls of an account's row, by what the core answers where the account stands; null for an account the core does not run. */
export function accountControls({
  source,
  managed,
  configured,
  status,
  checking,
  check,
  candidate,
  streams,
  secrets
}: Pick<
  Source,
  "source" | "managed" | "configured" | "status" | "checking" | "check" | "candidate" | "streams" | "secrets"
>): AccountControls | null {
  if (!managed) return null
  // The core and the shell refuse an account a sign-in made a choice, a rest, a read now and a credential in its grant's place.
  if (signsIn(source)) {
    return {
      buttons: [
        { control: "check", off: checking },
        { control: "remove", off: false }
      ],
      choosing: false
    }
  }
  // The core takes a choice of what to read only while the source's last answer passed, whatever a later check came to.
  const passed = check?.answer?.problem === null
  // The core takes one offered credential at a time, and refuses the next until it has settled the one before.
  const offered = candidate?.state === "checking"
  const paused = status === "paused"
  // A credential offered in the account's place never turns the check off: one whose check failed for good is listed as
  // being checked until a check is asked for again.
  const shown: Array<[AccountControl, boolean, boolean]> = [
    ["check", true, checking],
    ["pause", configured && !paused, false],
    ["readAgain", configured && !paused, false],
    ["resume", configured && paused, false],
    ["confirmSweep", streams.some((stream) => stream.sweepHeld !== null), paused],
    ["choose", configured && passed, false],
    // The core lists a slot for each secret of the account's source: a folder's has none to replace.
    ["replace", secrets.length > 0, offered],
    ["remove", true, false]
  ]
  return { buttons: shown.filter(([, drawn]) => drawn).map(([control, , off]) => ({ control, off })), choosing: passed && !configured }
}

/** What confirms one held sweep: `sources.confirmSweep` as a window calls it, answered done or with the core's code. */
export type ConfirmSweep = (sweep: MethodParams<"sources.confirmSweep">) => Promise<{ ok: true } | { ok: false; error: CoreFailure }>

/** Confirms each held sweep of an account in the list's order, and answers done, or with the first refusal, after which it asks no more. */
export async function confirmHeldSweeps(
  confirm: ConfirmSweep,
  { accountId, streams }: Pick<Source, "accountId" | "streams">
): Promise<{ ok: true } | { ok: false; error: CoreFailure }> {
  for (const { stream, sweepHeld } of streams) {
    if (sweepHeld === null) continue
    // Named by the time the list gave: a sweep that began since is not let go unseen.
    const reply = await confirm({ accountId, stream, at: sweepHeld.at })
    if (!reply.ok) return reply
  }
  return { ok: true }
}

/**
 * A stream's name as its row shows it: with a container's name in the place of its id, where the last check offered a
 * container whose id is a whole part of the name. Parts are what ":" and "/" set apart.
 */
export function streamInWords(stream: string, offered: ReadonlyArray<{ id: string; name: string }>): string {
  return stream
    .split(/([:/])/)
    .map((part) => offered.find(({ id }) => id === part)?.name ?? part)
    .join("")
}

/** How far behind a stream is, in words; null under an hour, which every stream is between two reads at its own pace. */
export function lagInWords(lagMs: number | null): string | null {
  if (lagMs === null || lagMs < HOUR_MS) return null
  if (lagMs < DAY_MS) return t("{count} h behind", { count: Math.floor(lagMs / HOUR_MS) })
  const days = Math.floor(lagMs / DAY_MS)
  return days === 1 ? t("1 day behind") : t("{count} days behind", { count: counted(days) })
}

const MINUTE_MS = 60_000

/** About how long a read has left, in words that go inside a sentence: in minutes, hours or days, whichever is nearest. */
export function timeLeftInWords(leftMs: number): string {
  if (leftMs < MINUTE_MS) return t("less than a minute left")
  const minutes = Math.round(leftMs / MINUTE_MS)
  if (minutes < 60) return minutes === 1 ? t("about 1 minute left") : t("about {count} minutes left", { count: minutes })
  const hours = Math.round(leftMs / HOUR_MS)
  if (hours < 24) return hours === 1 ? t("about 1 hour left") : t("about {count} hours left", { count: hours })
  const days = Math.round(leftMs / DAY_MS)
  return days === 1 ? t("about 1 day left") : t("about {count} days left", { count: counted(days) })
}

/** A share of a read as the nearest whole percent, but 100 only for a read that is done. */
export function percentDone(fraction: number): number {
  return fraction >= 1 ? 100 : Math.min(99, Math.round(fraction * 100))
}

/** How far an account's read from the start has got and about how long it has left, as far as the core can tell. */
export function readingInWords({ fraction, leftMs }: NonNullable<Source["reading"]>): string {
  const left = leftMs === null ? null : timeLeftInWords(leftMs)
  if (fraction === null) return left === null ? t("Reading") : t("Reading: {left}", { left })
  const percent = percentDone(fraction)
  return left === null
    ? t("Reading: {percent}% done, working out the time left", { percent })
    : t("Reading: {percent}% done, {left}", { percent, left })
}

/** How far the work that makes an account's first read searchable has got, and about how long it has left or why it waits. */
export function preparingInWords({ fraction, leftMs, held }: NonNullable<Source["preparing"]>): string {
  const percent = percentDone(fraction)
  switch (held) {
    case "over_cap":
      return t(
        "Getting ready for search: {percent}% done. Paused: what Kuroko did by itself in the last 24 hours reached the cap. Usage says more.",
        { percent }
      )
    case "unpriced_model":
      return t(
        "Getting ready for search: {percent}% done. Paused: Kuroko has no price for a model it uses. Under Models, choose Default.",
        { percent }
      )
    case "meeting":
      return t("Getting ready for search: {percent}% done. Paused until the meeting ends.", { percent })
    case null:
      return leftMs === null
        ? t("Getting ready for search: {percent}% done, working out the time left", { percent })
        : t("Getting ready for search: {percent}% done, {left}", { percent, left: timeLeftInWords(leftMs) })
  }
}

/** How far a stream's read from the start has got, in words; null where it is not under way or its source cannot tell. */
function streamReadingInWords(reading: SourceStream["reading"]): string | null {
  if (reading === null || reading.fraction === null) return null
  const percent = percentDone(reading.fraction)
  return reading.leftMs === null
    ? t("{percent}% read", { percent })
    : t("{percent}% read, {left}", { percent, left: timeLeftInWords(reading.leftMs) })
}

/** Until when a stream's reading is limited, in words that never say who limits it: the source, or a pace Kuroko keeps of its own. */
function limitInWords(limitedUntil: string, now: Date): string {
  const until = new Date(limitedUntil)
  const time = timeOfDay(limitedUntil)
  if (daysAhead(until, now) === 0) return t("Reading is limited until {time}", { time })
  return t("Reading is limited until {date}, {time}", { date: dateInWords(until, now), time })
}

/** How many of a stream's items are set aside to be read again, in words; null when none is. */
function setAsideInWords(setAside: number | null): string | null {
  if (setAside === null || setAside === 0) return null
  return setAside === 1
    ? t("1 item set aside to be read again")
    : t("{count} items set aside to be read again", { count: counted(setAside) })
}

/**
 * What a stream's row says beside when it was last read: how far its read from the start has got, how far behind it is, until
 * when it is limited, what is set aside.
 */
export function streamFactsInWords(
  { reading, lagMs, limitedUntil, setAside }: Pick<SourceStream, "reading" | "lagMs" | "limitedUntil" | "setAside">,
  { status }: Pick<Source, "status">,
  now: Date
): string[] {
  // A paused account is not behind: nothing is to be read while it rests.
  const lag = status === "paused" ? null : lagInWords(lagMs)
  const limit = limitedUntil === null ? null : limitInWords(limitedUntil, now)
  return [streamReadingInWords(reading), lag, limit, setAsideInWords(setAside)].filter((fact) => fact !== null)
}

/** What a row says of the copy of one repository's code, and whether something is wrong with it. */
export function codeCopyInWords({ committedAt, files, reading, error }: Source["code"][number], now: Date): CredentialWords {
  if (error !== null) return { words: codeFailureInWords(error), wrong: true }
  if (reading !== null) {
    const counts = { done: counted(reading.done), total: counted(reading.total) }
    return { words: t("{done} of {total} files read", counts), wrong: false }
  }
  if (committedAt === null) return { words: t("Nothing is committed yet"), wrong: false }
  const when = { day: dayInWords(new Date(committedAt), now), time: timeOfDay(committedAt) }
  return { words: t("{count} files · last commit: {day}, {time}", { count: counted(files), ...when }), wrong: false }
}

function codeFailureInWords(code: string): string {
  switch (code) {
    case "forbidden":
      return t("Kuroko may not read this code. Give the token the Contents permission, read-only, then press Read again.")
    case "too_large":
      return t("This repository holds more code than Kuroko reads, so its code is left out.")
    default:
      return t("The last run failed ({code})", { code })
  }
}

/** Whether the sources hold a repository whose code Kuroko could read: only then is its switch shown. */
export function holdsCode(sources: ReadonlyArray<Pick<Source, "source" | "managed" | "configured">>): boolean {
  return sources.some(({ source, managed, configured }) => source === "github" && managed && configured)
}

/** What the switch for the code does while it is on, what it sends and to whom, and what turning it off erases. */
export function codeSwitchInWords(): string {
  return t(
    "While this is on, Kuroko keeps a copy of the main branch of each GitHub repository you chose on this Mac, and looks for a newer commit every five minutes. When a question is about the code, Kuroko sends your answer models the pieces of code it looks at. It needs an OpenAI model for Deep answers, and a token with the Contents permission, read-only. Turning it off erases the copies."
  )
}

/** What a row says of a stream whose sweep waits to be confirmed; null for a stream none waits for. */
export function sweepHeldInWords(
  { stream, sweepHeld }: Pick<SourceStream, "stream" | "sweepHeld">,
  offered: ReadonlyArray<{ id: string; name: string }>
): string | null {
  if (sweepHeld === null) return null
  // A sweep is held back only where more than 20 items were missing, so neither count is ever one.
  return t("{stream}: {missing} of the {of} items Kuroko holds were not among those the source lists now, so nothing was changed.", {
    stream: streamInWords(stream, offered),
    missing: counted(sweepHeld.missing),
    of: counted(sweepHeld.of)
  })
}

/** What follows the notices of an account's held sweeps: what may have happened, and what the control does. */
export const SWEEP_HELD_IN_WORDS = t(
  "They may have been deleted at the source, or the credential may see less than it did. If you ask about them, Kuroko asks the source for each one: what the source says was deleted is erased here, and what it does not show is hidden from search and answers until the source lists it again."
)

/** How many days back a first read goes unless the user asks for everything. */
export const FIRST_READ_DAYS = 365

/** One answer to "how far back": the time nothing older than which is read, or null for everything. */
export interface SinceChoice {
  id: "kept" | "year" | "everything"
  label: string
  since: string | null
}

/** How far back an account can be set to read, the first being what the form starts on. */
export function sinceChoices({ source, configured, since }: Pick<Source, "source" | "configured" | "since">, now: Date): SinceChoice[] {
  // A source read whole is set to read everything: the core refuses any time for it.
  if (sourceKind(source)?.since === false) return [{ id: "everything", label: t("Everything"), since: null }]
  if (!configured) {
    return [
      { id: "year", label: t("The last twelve months"), since: new Date(now.getTime() - FIRST_READ_DAYS * DAY_MS).toISOString() },
      { id: "everything", label: t("Everything"), since: null }
    ]
  }
  if (since === null) return [{ id: "everything", label: t("Everything"), since: null }]
  return [
    { id: "kept", label: t("From {date}, as now", { date: dateInWords(new Date(since), now) }), since },
    { id: "everything", label: everythingInWords(source, since, now), since: null }
  ]
}

/** What the choice of everything says to an account set up with a time: how far back it reads, and whether from the start again. */
function everythingInWords(source: string, since: string, now: Date): string {
  const reachDays = sourceKind(source)?.reachDays
  // Moving the time back has the core read every stream again from its start, which the choice says.
  if (reachDays === undefined) return t("Everything, read again from the start")
  // The core's own comparison: a source of a reach starts again only where the old time lies within it, so not at its very edge.
  return Date.parse(since) > now.getTime() - reachDays * DAY_MS
    ? t("The last {days} days, read again from the start", { days: reachDays })
    : t("The last {days} days, nothing read again", { days: reachDays })
}

/** The ids `sources.configure` is sent: the ticked ones among those the last check offered, in the check's order. */
export function chosenContainers(offered: ReadonlyArray<{ id: string }>, ticked: ReadonlySet<string>): string[] {
  return offered.map(({ id }) => id).filter((id) => ticked.has(id))
}

/** What the form says under its list: that leaving a container out erases nothing. */
export function leftOutInWords(): string {
  return t("Leaving one out stops its reading. What Kuroko already read from it stays until you remove the account.")
}

/** That containers chosen earlier are offered no more, and that saving leaves them out; null when every one still is. */
export function droppedInWords({ source, containers, check }: Pick<Source, "source" | "containers" | "check">): string | null {
  const offered = new Set((check?.answer?.containers ?? []).map(({ id }) => id))
  const count = containers.filter((id) => !offered.has(id)).length
  if (count === 0) return null
  // What a folder offers follows what it holds: a part of it that is gone is offered no more.
  if (isFolderSource(source)) {
    return count === 1
      ? t("1 chosen earlier is not offered for the folder as it is now. Saving leaves it out.")
      : t("{count} chosen earlier are not offered for the folder as it is now. Saving leaves them out.", { count: counted(count) })
  }
  return count === 1
    ? t("1 chosen earlier is not offered by the credential now. Saving leaves it out.")
    : t("{count} chosen earlier are not offered by the credential now. Saving leaves them out.", { count: counted(count) })
}

/** What stands in the form's place when the account's check passed and offered nothing that could be chosen. */
export function nothingOfferedInWords(source: string): string {
  if (isFolderSource(source)) {
    return t("This folder holds nothing Kuroko reads yet. Put a Markdown, text or PDF file in it, then press Check the folder.")
  }
  return t("This credential can read no {containers} yet. Give it access at the source, then check again.", {
    containers: sourceKind(source)?.containers ?? t("parts")
  })
}

/** The container a folder's check offers for the whole folder; each other one it offers is a part of the folder. */
const WHOLE_FOLDER = "."

/**
 * What stands in the form's place for a folder whose last check offered it only the other way than it is set to be read, whole
 * or in parts; null otherwise. The core refuses such a choice: each way reads every file under ids of its own.
 */
export function otherWayInWords({ source, containers, check }: Pick<Source, "source" | "containers" | "check">): string | null {
  const offered = (check?.answer?.containers ?? []).map(({ id }) => id)
  const readWhole = containers.includes(WHOLE_FOLDER)
  const readInParts = containers.some((id) => id !== WHOLE_FOLDER)
  const refused = (id: string): boolean => (id === WHOLE_FOLDER ? readInParts : readWhole)
  if (!isFolderSource(source) || offered.length === 0 || !offered.every(refused)) return null
  return readWhole
    ? t(
        "This folder was set up to be read whole, and it is now too large for that. To choose its folders one by one, remove it and add it again."
      )
    : t(
        "This folder was set up to be read in parts, and it is now small enough to read whole. To read it whole, remove it and add it again."
      )
}

/** The secrets as a form sends them, each without the blanks around a paste, by slot; null while one of the slots is empty. */
export function typedSecrets(slots: readonly string[], typed: Readonly<Record<string, string>>): SourceSecrets | null {
  const secrets = slots.map((slot): [string, string] => [slot, (typed[slot] ?? "").trim()])
  return slots.length > 0 && secrets.every(([, value]) => value !== "") ? Object.fromEntries(secrets) : null
}

/** What the Add form holds for the source chosen: what is typed into each secret's field, and whether the notice's box is ticked. */
export interface AddEntry {
  typed: Readonly<Record<string, string>>
  agreed: boolean
}

/**
 * The entry the form holds when it opens, once another source is chosen, and after a reply that took the credential: nothing
 * typed, nothing ticked.
 */
export function emptyEntry(): AddEntry {
  return { typed: {}, agreed: false }
}

/** Whether the Add form may send: a secret for every slot and, for a source with a notice, the box ticked. */
export function mayAdd(kind: SourceKind | undefined, secrets: SourceSecrets | null, agreed: boolean): boolean {
  return secrets !== null && (kind?.notice === undefined || agreed)
}

/** The most characters a new account's name may have. The protocol's own limit for a label, which a test holds this to. */
export const MOST_LABEL_CHARACTERS = 100

/** What a new account is called: what was typed, or the source's name as its maker writes it when nothing was. */
export function typedLabel(typed: string, source: SourceName): string {
  return typed.trim() === "" ? SOURCE_KINDS[source].name : typed.trim()
}

/** What the form sends to add a folder: the name typed without the blanks around it, or none, for the shell to name it after the folder. */
export function folderRequest(typed: string): { label?: string } {
  const label = typed.trim()
  return label === "" ? {} : { label }
}

/** What the form that adds a source says of what connecting one sends, and to whom. */
export function connectingInWords(): string {
  return t(
    "Connecting a source sends the title and text of each item it reads to your embedding provider, and excerpts to your answer model, and to the model that checks its lines, when you ask a question. Its comments, messages and documents, but no direct message, also go to the model that serves Reading for search, excerpt by excerpt, to list what each settles, and the sentences it lists go to your embedding provider too."
  )
}

/** What a form does once the shell answered. */
export interface AfterReply {
  /** Whether what was typed is dropped from the window: once the shell took it. After a refusal it stays, to be sent again. */
  emptied: boolean
  /** Whether the window then asks the core to check the account. */
  check: boolean
}

/**
 * What follows the shell's answer to a connection, Google's sign-in included, or to a replacement for the account the form was
 * drawn for. The core checks an offer itself, so a check is asked after a replacement only for an account no check had named anybody for.
 */
export function afterReply(reply: GoogleConnectReply | SourceCredentialReply, replaced?: Pick<Source, "identity">): AfterReply {
  return { emptied: reply.ok, check: reply.ok && (replaced === undefined || replaced.identity === null) }
}

/** What a row says when the core refused something asked of an account. */
export function accountFailureInWords(error: CoreFailure): string {
  if (error.code === "conflict") return t("That does not fit where the account stands right now. Look at its row, then try again.")
  if (error.code === "not_found") return t("This account is gone, or is not one Kuroko runs.")
  return failureInWords(error)
}

/** Why a sign-in with Google connected nothing, in words that say what to do next. */
export function signInFailureInWords(code: GoogleSignInFailure): string {
  switch (code) {
    case "cancelled":
      return t("The sign-in with Google was cancelled, so nothing was connected. Press Connect to try again.")
    // A client takes only the account that made it, and Google answers another one in the browser alone: nothing comes back.
    case "timed_out":
      return t(
        "Google sent nothing back within five minutes, so nothing was connected. If Google said client_user_mismatch, your browser is using another Google account than the one that made the client: switch to that account, then press Connect again. Otherwise press Connect again and allow Kuroko within five minutes."
      )
    case "state_mismatch":
      return t("The answer your browser brought back was not this sign-in's, so nothing was connected. Press Connect to try again.")
    case "issuer_mismatch":
      return t("The answer your browser brought back did not come from Google, so nothing was connected. Press Connect to try again.")
    case "refused":
      return t(
        "Google refused the sign-in, so nothing was connected. Check that the client ID and secret are the ones in your client's JSON file, then press Connect again."
      )
    // These can end a sign-in after Allow, when Google holds a grant that Kuroko kept no token of: only the user can end it there.
    case "no_calendar":
      return t(
        "The box for your calendar's events was left unticked at Google, so nothing was connected. Press Connect again and leave it ticked. If you clicked Allow, Kuroko stays listed under your Google Account's third-party access until you remove it there."
      )
    case "unavailable":
      return t(
        "Kuroko could not finish the sign-in with Google, so nothing was connected. Try again in a moment. If you clicked Allow, Kuroko stays listed under your Google Account's third-party access until you remove it there."
      )
    case "bad_response":
      return t(
        "Google's answer was not one Kuroko can use, so nothing was connected. Press Connect to try again. If you clicked Allow, Kuroko stays listed under your Google Account's third-party access until you remove it there."
      )
  }
}

/**
 * Why a source was not connected, in words: Google's sign-in by how it ended, the shell's own words as they are, or the core's code,
 * and, where Google had made its grant, that Kuroko stays listed there.
 */
export function connectFailureInWords(reply: Extract<GoogleConnectReply, { ok: false }>): string {
  if ("signIn" in reply) return signInFailureInWords(reply.signIn)
  const why = "message" in reply ? reply.message : accountFailureInWords(reply.error)
  if (!("granted" in reply)) return why
  return t("{why} Kuroko stays listed under your Google Account's third-party access until you remove it there.", { why })
}

/** What became of a credential handed over in place of an account's own, in words, and whether that is something wrong. */
export function credentialReplyInWords(reply: SourceCredentialReply): CredentialWords {
  if (reply.ok && reply.saved) {
    return reply.inUse
      ? { words: t("The new credential is in use and saved."), wrong: false }
      : {
          words: t(
            "The new credential is saved. Kuroko's core was started again while it was being saved and may still use the old one: quit Kuroko and open it again."
          ),
          wrong: true
        }
  }
  // The vault's own words follow, which say that it was not saved and what to do about it.
  if (reply.ok) return { words: t("The new credential is in use until Kuroko next starts. {why}", { why: reply.message }), wrong: true }
  if ("refused" in reply) return { words: refusalInWords(reply.refused), wrong: true }
  return { words: "message" in reply ? reply.message : accountFailureInWords(reply.error), wrong: true }
}

/** What the row of an account a sign-in made says of when it is read; null for any other, whose streams say when each was. */
export function whenReadInWords({ source }: Pick<Source, "source">): string | null {
  return signsIn(source) ? t("Its calendar is read only while the meeting brief or the cue is on.") : null
}

/** What removing an account takes away, which is asked before it is done. */
export function removalInWords({ source, label, secrets }: Pick<Source, "source" | "label" | "secrets">): string {
  // Its removal has Google revoke the grant a sign-in made: the one request of Kuroko's that changes anything at a source.
  if (signsIn(source) && secrets.every(({ held }) => held)) {
    return t(
      "Remove {label}? Kuroko erases its calendar rows at once, drops its credential from this Mac and asks Google to end Kuroko's access. Kuroko's backups made before now still hold calendar rows until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it.",
      { label }
    )
  }
  // The core asks for the revocation only with the grant's three secrets: without them only the user can end the grant at Google.
  if (signsIn(source)) {
    return t(
      "Remove {label}? Kuroko erases its calendar rows at once and drops its credential from this Mac. It cannot ask Google to end Kuroko's access, since it holds no credential for this account right now: remove Kuroko under your Google Account's third-party access. Kuroko's backups made before now still hold calendar rows until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it.",
      { label }
    )
  }
  // A folder's account keeps no credential, and the folder's files are the user's own.
  if (isFolderSource(source)) {
    return t(
      "Remove {label}? What Kuroko read from it leaves search at once and is removed from Kuroko's database in the background, and an answer that quoted it loses those words as that happens, moments later. Kuroko's backups made before now still hold what was read until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it. Nothing changes in the folder.",
      { label }
    )
  }
  return t(
    "Remove {label}? What Kuroko read from it leaves search at once and is removed from Kuroko's database in the background, and an answer that quoted it loses those words as that happens, moments later. Its credential is dropped from this Mac. Kuroko's backups made before now still hold what was read until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it. Nothing changes at the source.",
    { label }
  )
}
