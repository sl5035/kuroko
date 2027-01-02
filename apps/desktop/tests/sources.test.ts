import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  DEVELOPMENT_SOURCE_NAMES,
  ERROR_CODES,
  METHODS,
  SOURCE_NAMES,
  SOURCE_SECRET_SLOTS,
  type MethodParams,
  type MethodResult
} from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { CALENDAR_SCOPE } from "../src/main/google/oauth"
import { CoreQuery } from "../src/renderer/lib/coreQuery"
import { answeredInWords } from "../src/renderer/lib/sourceActions"
import {
  accountControls,
  accountFailureInWords,
  accountIsWell,
  accountStateInWords,
  afterReply,
  candidateInWords,
  chosenContainers,
  codeCopyInWords,
  codeSwitchInWords,
  confirmHeldSweeps,
  connectFailureInWords,
  connectingInWords,
  credentialInWords,
  credentialReplyInWords,
  droppedInWords,
  emptyEntry,
  failuresInWords,
  FIRST_READ_DAYS,
  folderRequest,
  holdingsInWords,
  holdsCode,
  isFolderSource,
  lagInWords,
  lastReadInWords,
  leftOutInWords,
  mayAdd,
  MOST_LABEL_CHARACTERS,
  nothingOfferedInWords,
  offeredSources,
  otherWayInWords,
  percentDone,
  preparingInWords,
  readingInWords,
  removalInWords,
  runFailureInWords,
  signInFailureInWords,
  sinceChoices,
  sourceKind,
  sourceStateInWords,
  streamFactsInWords,
  streamInWords,
  SWEEP_HELD_IN_WORDS,
  sweepFailureInWords,
  sweepHeldInWords,
  timeLeftInWords,
  typedLabel,
  typedSecrets,
  whenReadInWords,
  type AccountControl,
  type ConfirmSweep,
  type CredentialWords,
  type Source,
  type SourceKind,
  type SourceStream
} from "../src/renderer/lib/sources"
import { failureInWords, unreadOf } from "../src/renderer/lib/unread"
import type { CoreCallReply, CoreFailure, GoogleSignInFailure, SourceCredentialReply } from "../src/shared/ipc"

type Listed = MethodResult<"sources.list">

const RUNNING = { state: "ready", reason: "connected" } as const
const ACCOUNT_SHAPE = METHODS["sources.list"].result.shape.accounts.element.shape

/** A moment by this machine's clock, as the core writes one: the helpers read the day and the hour by that clock. */
function at(year: number, month: number, day: number, hour = 9, minute = 0): string {
  return new Date(year, month - 1, day, hour, minute).toISOString()
}

/** What a stream says of its reading while no job of the core reads it. */
const NOT_RUN = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null, sweepHeld: null, sweepFailed: null, reading: null }

/** A source that is connected and holds nothing, as the core lists one it does not run itself, unless the test says more. */
function source(accountId: string, more: Partial<Source> = {}): Source {
  return {
    accountId,
    source: "fixture",
    label: accountId,
    status: "connected",
    managed: false,
    configured: false,
    containers: [],
    since: null,
    identity: null,
    checking: false,
    check: null,
    secrets: [],
    candidate: null,
    code: [],
    streams: [],
    reading: null,
    preparing: null,
    events: 0,
    chunks: 0,
    failures: 0,
    ...more
  }
}

/** An answer of the core's, which has to be one the protocol takes. */
function listed(...accounts: Source[]): Listed {
  return METHODS["sources.list"].result.parse({ accounts })
}

/** The moment an account's row is read at in the tests of what it says, by this machine's clock. */
const NOW = new Date(2026, 11, 6, 15, 0)

type Check = NonNullable<Source["check"]>
type CheckAnswer = NonNullable<Check["answer"]>

/** What a source said of a credential that passed its check, unless the test says more. */
function answered(more: Partial<CheckAnswer> = {}): CheckAnswer {
  return { problem: null, missing: [], containers: [], expiresAt: null, ...more }
}

/** A check that ended the day before: one the source answered, unless the test gives the code of why it could not be made. */
function checked(answer: CheckAnswer | null = answered(), error: string | null = null): Check {
  return { at: at(2026, 12, 5), error, answer }
}

/** An account the core runs that reads with nothing wrong, unless the test says more: a listing the protocol takes. */
function account(more: Partial<Source> = {}): Source {
  const reading = { managed: true, configured: true, check: checked(), secrets: [{ slot: "token", held: true }] }
  return listed(source("01JABCDEFGHJKMNPQRSTVWXYZ0", { ...reading, ...more })).accounts[0]
}

/** A credential offered in place of an account's own, which the core is still checking. */
const OFFERED = { offerId: "01JABCDEFGHJKMNPQRSTVWXYZ1", state: "checking", problem: null } as const

/** What a listing says of an offered credential that the core did not take, with the core's code for why. */
function refused(problem: string | null): Pick<Source, "candidate"> {
  return { candidate: { ...OFFERED, state: "refused", problem } }
}

const NOT_HELD = [{ slot: "token", held: false }]

/** A stream of an account the core runs, as it lists one read through with nothing wrong, unless the test says more. */
function listedStream(stream: string, more: Partial<SourceStream> = {}): SourceStream {
  return { stream, lastOkAt: at(2026, 12, 6, 14, 30), lastError: null, ...NOT_RUN, lagMs: 0, setAside: 0, ...more }
}

/** A sweep held back after its stream's listing left out 21 of the 25 items Kuroko holds of it. */
const HELD_SWEEP = { at: at(2026, 12, 6, 3, 0), missing: 21, of: 25 }

/** A sweep given up because the source said its stream is gone. */
const GIVEN_UP_SWEEP = { at: at(2026, 12, 6, 3, 0), error: "stream_gone" }

/** What a listing says of the three secrets of an account of Google: each held, or none. */
function googleSecrets(held: boolean): Source["secrets"] {
  return SOURCE_SECRET_SLOTS.google.map((slot) => ({ slot, held }))
}

/** An account of Google that a sign-in made and whose check passed, unless the test says more: nothing ever sets one up. */
function googleAccount(more: Partial<Source> = {}): Source {
  return account({ source: "google", label: "Google", configured: false, secrets: googleSecrets(true), ...more })
}

/** What the line of a credential says where no value is put into the sentence, each whole, in the order they are looked for. */
const LINES = {
  offerChecked: { words: "Checking the new credential…", wrong: false },
  offerNotChecked: { words: "The new credential has not been checked yet. Press Check the credential to check it now.", wrong: false },
  checked: { words: "Checking the credential…", wrong: false },
  notHeld: {
    words:
      "Kuroko holds no credential for this account right now. If your keychain is locked, unlock it and start Kuroko again. Otherwise replace the credential.",
    wrong: true
  },
  notHeldYet: {
    words: "Kuroko does not hold this account's credential yet. If that does not change in a moment, replace the credential.",
    wrong: false
  },
  notChecked: { words: "The credential has not been checked yet.", wrong: false },
  someoneElse: { words: "The saved credential now acts as someone else than this account does. Replace it.", wrong: true },
  refused: { words: "Credential refused: the source did not accept it at the last check. Replace the credential.", wrong: true },
  mayNotRead: { words: "The credential may not read what Kuroko needs. Give it read access at the source, then check again.", wrong: true },
  stopsToday: { words: "The credential stops working today.", wrong: false },
  stopsTomorrow: { words: "The credential stops working tomorrow.", wrong: false }
} satisfies Record<string, CredentialWords>

/** What the line of the credential of an account a sign-in made says where another account's has its credential replaced. */
const SIGNED_IN_LINES = {
  notHeld: {
    words:
      "Kuroko holds no credential for this account right now. If your keychain is locked, unlock it and start Kuroko again. Otherwise remove this account, then connect Google again.",
    wrong: true
  },
  notHeldYet: {
    words:
      "Kuroko does not hold this account's credential yet. If that does not change in a moment, remove this account, then connect Google again.",
    wrong: false
  },
  someoneElse: {
    words: "The saved credential now acts as someone else than this account does. Remove this account, then connect Google again.",
    wrong: true
  },
  refused: {
    words:
      "Credential refused: Google did not accept it at the last check. Remove this account, then connect Google again. If its client went unused for six months, Google deleted it: make a new one first, as the set-up page shows.",
    wrong: true
  },
  unticked: {
    words:
      "The credential may not see your calendar's events: their box was left unticked when you allowed Kuroko. Remove this account, then connect Google again with that box ticked.",
    wrong: true
  }
} satisfies Record<string, CredentialWords>

/** An account the core runs that reads a folder on this Mac, unless the test says more: the core lists no secret for it. */
function folder(more: Partial<Source> = {}): Source {
  return account({ source: "localfs", secrets: [], ...more })
}

/** What the line of a folder's account says where no value is put into the sentence, each whole: never a word of a credential. */
const FOLDER_LINES = {
  checking: { words: "Checking the folder…", wrong: false },
  notChecked: { words: "The folder has not been checked yet.", wrong: false },
  notFound: { words: "Kuroko cannot find the folder. If it is on a disk, connect the disk.", wrong: true },
  another: { words: "The folder at that place is not the one you added. Remove it and add it again.", wrong: true },
  mayNotRead: {
    words:
      "Kuroko may not read this folder. Allow it under System Settings → Privacy & Security → Files & Folders, then press Check the folder.",
    wrong: true
  }
} satisfies Record<string, CredentialWords>

/** Where a sign-in that ended after Allow leaves Kuroko: Google keeps the grant it gave, and Kuroko no token to give it up with. */
const STILL_LISTED = "If you clicked Allow, Kuroko stays listed under your Google Account's third-party access until you remove it there."

/** What the form that connects Google says of each way a sign-in ends with no account, each whole: the compiler asks for every one. */
const SIGN_IN_WORDS: Record<GoogleSignInFailure, string> = {
  cancelled: "The sign-in with Google was cancelled, so nothing was connected. Press Connect to try again.",
  timed_out:
    "Google sent nothing back within five minutes, so nothing was connected. If Google said client_user_mismatch, your browser is using another Google account than the one that made the client: switch to that account, then press Connect again. Otherwise press Connect again and allow Kuroko within five minutes.",
  state_mismatch: "The answer your browser brought back was not this sign-in's, so nothing was connected. Press Connect to try again.",
  issuer_mismatch: "The answer your browser brought back did not come from Google, so nothing was connected. Press Connect to try again.",
  refused:
    "Google refused the sign-in, so nothing was connected. Check that the client ID and secret are the ones in your client's JSON file, then press Connect again.",
  no_calendar: `The box for your calendar's events was left unticked at Google, so nothing was connected. Press Connect again and leave it ticked. ${STILL_LISTED}`,
  unavailable: `Kuroko could not finish the sign-in with Google, so nothing was connected. Try again in a moment. ${STILL_LISTED}`,
  bad_response: `Google's answer was not one Kuroko can use, so nothing was connected. Press Connect to try again. ${STILL_LISTED}`
}

/** Every way a sign-in with Google ends with no account. */
const SIGN_IN_FAILURES = Object.keys(SIGN_IN_WORDS) as GoogleSignInFailure[]

describe("a source's state, in a word", () => {
  it("is said of every state the protocol has", () => {
    expect(ACCOUNT_SHAPE.status.options.map(sourceStateInWords)).toEqual(["Connected", "Paused", "Failing"])
  })
})

describe("the Sources section", () => {
  it("has words for every source the protocol lists, and for no other name", () => {
    expect(SOURCE_NAMES.filter((name) => sourceKind(name) === undefined)).toEqual([])
    expect(sourceKind("fixture")).toEqual({
      name: "Fixture",
      offered: false,
      signsIn: false,
      containers: "streams",
      secrets: { token: "token" },
      credential: "Any text will do: this source reads a folder of made-up events and asks no service.",
      since: true
    })
    // Slack's token is named as Slack's own page of the app names it.
    expect(sourceKind("slack")).toEqual({
      name: "Slack",
      offered: true,
      signsIn: false,
      containers: "conversations",
      secrets: { userToken: "User OAuth Token" },
      credential: "Create your own Slack app from Kuroko's manifest, install it, and paste its User OAuth Token, which starts xoxp-.",
      since: true,
      reachDays: 90
    })
    // A folder on this Mac holds no credential: its sentence says what is read, and the form's own says what is sent where.
    expect(sourceKind("localfs")).toEqual({
      name: "A folder",
      offered: true,
      signsIn: false,
      containers: "folders",
      secrets: {},
      credential: "Choose a folder on this Mac: Kuroko reads the Markdown, text and PDF files in it and in the folders inside it.",
      since: false
    })
    // The meetings Kuroko keeps are a source with no connector, and "constructor" is a name every object inherits.
    expect(sourceKind("meeting")).toBeUndefined()
    expect(sourceKind("constructor")).toBeUndefined()
  })

  // Google's grant is taken by a sign-in in the browser, which makes the account with it. Every other credential is pasted.
  it("has an account of Google alone made by a sign-in", () => {
    expect(SOURCE_NAMES.filter((name) => sourceKind(name)?.signsIn === true)).toEqual(["google"])
  })

  it("says Finish setting up of an account the core runs that reads nothing yet, and else the word of what was asked of it", () => {
    const inWords = (managed: boolean, configured: boolean): string[] =>
      ACCOUNT_SHAPE.status.options.map((status) => `${status}: ${accountStateInWords({ source: "linear", managed, configured, status })}`)

    expect(inWords(true, false)).toEqual(["connected: Finish setting up", "paused: Finish setting up", "error: Finish setting up"])
    expect(inWords(true, true)).toEqual(["connected: Connected", "paused: Paused", "error: Failing"])
    // An account the core does not run is listed as not set up, whatever it reads: nothing is left to do for it here.
    expect(inWords(false, false)).toEqual(["connected: Connected", "paused: Paused", "error: Failing"])
  })

  // Nothing sets up an account a sign-in made: its calendar is read while a switch asks for it, and nothing is left to do here.
  it("never says Finish setting up of an account a sign-in made, set up or not, and says the word of what was asked of it", () => {
    const inWords = (configured: boolean): string[] =>
      ACCOUNT_SHAPE.status.options.map(
        (status) => `${status}: ${accountStateInWords({ source: "google", managed: true, configured, status })}`
      )

    expect(inWords(false)).toEqual(["connected: Connected", "paused: Paused", "error: Failing"])
    expect(inWords(true)).toEqual(["connected: Connected", "paused: Paused", "error: Failing"])
  })

  // A source for development needs what no form asks for, and is connected from the command line.
  it("offers no source for development, and every other source the protocol lists, in the protocol's order", () => {
    expect(offeredSources()).toEqual(SOURCE_NAMES.filter((name) => !DEVELOPMENT_SOURCE_NAMES.includes(name)))
    expect(offeredSources().filter((name) => DEVELOPMENT_SOURCE_NAMES.includes(name))).toEqual([])
  })

  // A form has a field for each of them, and the shell takes a credential only with one secret for each slot.
  it("names every secret of every source, by the slots the protocol gives the source and in their order", () => {
    const named = SOURCE_NAMES.map((name) => Object.entries<string>(sourceKind(name)?.secrets ?? {}))

    expect(named.map((secrets) => secrets.map(([slot]) => slot))).toEqual(SOURCE_NAMES.map((name) => [...SOURCE_SECRET_SLOTS[name]]))
    expect(named.flat().filter(([, word]) => word.trim() === "")).toEqual([])
  })

  it("says for every source what credential to make there, in a sentence of its own", () => {
    const sentences = SOURCE_NAMES.map((name) => sourceKind(name)?.credential ?? "")

    expect(sentences.filter((sentence) => !/^[A-Z].*\.$/.test(sentence))).toEqual([])
    expect(new Set(sentences).size).toBe(SOURCE_NAMES.length)
  })

  // The shell's own dialog chooses the folder, so the form that adds one has no field to paste into.
  it("offers a folder, with no secret to paste", () => {
    expect(offeredSources()).toContain("localfs")
    expect(sourceKind("localfs")?.secrets).toEqual({})
    // Every other source keeps a secret, and a name this build has no connector for is no folder.
    expect(SOURCE_NAMES.filter(isFolderSource)).toEqual(["localfs"])
    expect(isFolderSource("meeting")).toBe(false)
    expect(isFolderSource("constructor")).toBe(false)
  })
})

describe("the line of an account's credential", () => {
  const line = (more: Partial<Source>): CredentialWords | null => credentialInWords(account(more), NOW)

  it("says that an offered credential has not been checked yet, and what to press, while no check is under way", () => {
    expect(line({ candidate: OFFERED })).toEqual(LINES.offerNotChecked)
  })

  it("says that the account's own credential is being checked", () => {
    expect(line({ checking: true })).toEqual(LINES.checked)
  })

  // A secret the keychain would not open at a start is handed to no core, which then lists it as not held.
  it("warns that Kuroko holds no credential for an account that was checked or set up before", () => {
    expect(line({ secrets: NOT_HELD, configured: false })).toEqual(LINES.notHeld)
    expect(line({ secrets: NOT_HELD, check: null })).toEqual(LINES.notHeld)
    // One secret of two that is not held is a credential that is not held.
    expect(line({ secrets: [{ slot: "appId", held: true }, ...NOT_HELD] })).toEqual(LINES.notHeld)
  })

  // An account that is being connected is listed before its credential is sealed and handed to the core.
  it("says without a warning that Kuroko does not hold the credential yet, of an account neither checked nor set up", () => {
    expect(line({ secrets: NOT_HELD, configured: false, check: null })).toEqual(LINES.notHeldYet)
  })

  it("says that the credential has not been checked yet", () => {
    expect(line({ configured: false, check: null })).toEqual(LINES.notChecked)
  })

  it("warns that the saved credential acts as someone else than the account does", () => {
    expect(line({ check: checked(answered(), "other_identity") })).toEqual(LINES.someoneElse)
  })

  it("warns that the source refused the credential at the last check", () => {
    expect(line({ check: checked(answered({ problem: "auth_failed" })) })).toEqual(LINES.refused)
  })

  it("warns of the permissions the credential lacks by the source's names for them, and that it may not read where none is named", () => {
    const lacking = (missing: string[]): CredentialWords | null => line({ check: checked(answered({ problem: "forbidden", missing })) })

    expect(lacking(["issues", "pull_requests"])).toEqual({
      words: "The credential lacks a permission Kuroko needs: issues, pull_requests. Add it at the source, then check again.",
      wrong: true
    })
    expect(lacking(["issues"])).toEqual({
      words: "The credential lacks a permission Kuroko needs: issues. Add it at the source, then check again.",
      wrong: true
    })
    expect(lacking([])).toEqual(LINES.mayNotRead)
  })

  it("warns that the last check could not be made, with the core's code for why", () => {
    expect(line({ check: checked(answered(), "rate_limited") })).toEqual({
      words: "The last check could not be made (rate_limited). Check again in a moment.",
      wrong: true
    })
    // A first check that could not be made leaves no answer of the source's.
    expect(line({ configured: false, check: checked(null, "unavailable") })).toEqual({
      words: "The last check could not be made (unavailable). Check again in a moment.",
      wrong: true
    })
  })

  it("says nothing of a credential that passed its check and is given no time to stop working", () => {
    expect(line({})).toBeNull()
  })

  it("says nothing of an account the core does not run", () => {
    expect(credentialInWords(source("fixture-small"), NOW)).toBeNull()
  })

  // A folder holds no credential: its check asks whether Kuroko may read the folder, and whether it is still where it was added.
  it("speaks of the folder, not a credential, for each check of a folder", () => {
    const checks: Array<Partial<Source>> = [
      { checking: true },
      { configured: false, check: null },
      { check: checked(answered({ problem: "forbidden", missing: ["Files & Folders"] })) },
      { check: checked(answered(), "unavailable") },
      { check: checked(answered(), "stream_gone") },
      { check: checked(answered(), "internal") },
      {}
    ]
    const lines = checks.map((more) => credentialInWords(folder(more), NOW))

    expect(lines).toEqual([
      FOLDER_LINES.checking,
      FOLDER_LINES.notChecked,
      FOLDER_LINES.mayNotRead,
      FOLDER_LINES.notFound,
      FOLDER_LINES.another,
      { words: "The last check could not be made (internal). Check again in a moment.", wrong: true },
      null
    ])
    expect(lines.map((line) => line?.words ?? "").filter((words) => /credential/i.test(words))).toEqual([])
  })

  // The core keeps the folder's last answer beside a later check that could not be made, which says where the folder is now.
  it("says what the last check of a folder found, over what an earlier one answered", () => {
    const forbidden = answered({ problem: "forbidden", missing: ["Files & Folders"] })
    const after = (error: string): CredentialWords | null => credentialInWords(folder({ check: checked(forbidden, error) }), NOW)

    expect(after("unavailable")).toEqual(FOLDER_LINES.notFound)
    expect(after("stream_gone")).toEqual(FOLDER_LINES.another)
    expect(after("internal")).toEqual({ words: "The last check could not be made (internal). Check again in a moment.", wrong: true })
    expect(credentialInWords(folder({ checking: true, check: checked(forbidden, "unavailable") }), NOW)).toEqual(FOLDER_LINES.checking)
  })
})

describe("when a credential stops working, as the source said at a check that passed", () => {
  const stopping = (when: Date): CredentialWords | null =>
    credentialInWords(account({ check: checked(answered({ expiresAt: when.toISOString() })) }), NOW)
  const wasToStop = (date: string): CredentialWords => ({
    words: `The credential was to stop working on ${date}. Check it, and replace it if the source refuses it.`,
    wrong: true
  })

  it("was to stop working at now itself, and stops today one millisecond later", () => {
    expect(stopping(NOW)).toEqual(wasToStop("December 6"))
    expect(stopping(new Date(NOW.getTime() + 1))).toEqual(LINES.stopsToday)
  })

  it("stops today at 23:59:59.999 of this day, and tomorrow at 00:00:00 of the next", () => {
    expect(stopping(new Date(2026, 11, 6, 23, 59, 59, 999))).toEqual(LINES.stopsToday)
    expect(stopping(new Date(2026, 11, 7))).toEqual(LINES.stopsTomorrow)
  })

  it("stops tomorrow at 23:59:59.999 of the next day, and on its date two days on", () => {
    expect(stopping(new Date(2026, 11, 7, 23, 59, 59, 999))).toEqual(LINES.stopsTomorrow)
    expect(stopping(new Date(2026, 11, 8))).toEqual({ words: "The credential stops working on December 8.", wrong: false })
  })

  it("carries the year of a day of another year", () => {
    expect(stopping(new Date(2027, 2, 1, 9))).toEqual({ words: "The credential stops working on March 1, 2027.", wrong: false })
    expect(stopping(new Date(2025, 11, 28, 9))).toEqual(wasToStop("December 28, 2025"))
  })

  it("says of a day past that it was to stop then", () => {
    expect(stopping(new Date(2026, 11, 5, 9))).toEqual(wasToStop("December 5"))
  })

  // "Today" and "Yesterday" are words that begin a line, as the day of a meeting does: none stands inside a sentence.
  it("names no day Today or Yesterday", () => {
    const days = [new Date(2026, 11, 5, 9), new Date(2026, 11, 6, 9), NOW, new Date(2026, 11, 6, 18), new Date(2026, 11, 7, 9)]
    const said = days.map((day) => stopping(day)?.words ?? null)

    expect(said).not.toContain(null)
    expect(said.join(" ")).not.toMatch(/Today|Yesterday/)
  })
})

// Two of the line's sentences hold of each listing here: it says the one that is looked for first.
describe("the line of a credential, of a listing that has two things to say", () => {
  it.each<[string, Partial<Source>, CredentialWords]>([
    [
      "that an offered credential is being checked, over a check of the account's own",
      { candidate: OFFERED, checking: true },
      LINES.offerChecked
    ],
    ["that a check is under way, over a secret that is not held", { checking: true, secrets: NOT_HELD }, LINES.checked],
    [
      "that a check is under way, over a credential that was never checked",
      { checking: true, configured: false, check: null },
      LINES.checked
    ],
    [
      "that no credential is held, over one the source refused",
      { secrets: NOT_HELD, check: checked(answered({ problem: "auth_failed" })) },
      LINES.notHeld
    ],
    [
      "that no credential is held, over one that acts as someone else",
      { secrets: NOT_HELD, check: checked(answered(), "other_identity") },
      LINES.notHeld
    ],
    // How an account is listed between its connection and the seal of its credential.
    [
      "that the credential is not held yet, over one that was never checked",
      { secrets: NOT_HELD, configured: false, check: null },
      LINES.notHeldYet
    ],
    [
      "that the credential acts as someone else, over one the source refused",
      { check: checked(answered({ problem: "auth_failed" }), "other_identity") },
      LINES.someoneElse
    ],
    [
      "that the credential acts as someone else, over one that lacks a permission",
      { check: checked(answered({ problem: "forbidden", missing: ["issues"] }), "other_identity") },
      LINES.someoneElse
    ],
    [
      "that the source refused the credential, over a later check that could not be made",
      { check: checked(answered({ problem: "auth_failed" }), "rate_limited") },
      LINES.refused
    ],
    [
      "that the credential may not read, over a later check that could not be made",
      { check: checked(answered({ problem: "forbidden" }), "rate_limited") },
      LINES.mayNotRead
    ],
    [
      "that the last check could not be made, over the day the credential stops working on",
      { check: checked(answered({ expiresAt: at(2026, 12, 8) }), "rate_limited") },
      { words: "The last check could not be made (rate_limited). Check again in a moment.", wrong: true }
    ]
  ])("says %s", (_pair, more, says) => {
    expect(credentialInWords(account(more), NOW)).toEqual(says)
  })
})

// A sign-in makes an account of Google with its grant, and neither the core nor the shell takes a credential in that grant's
// place: a new grant comes with the account removed and Google connected again.
describe("the line of the credential of an account a sign-in made", () => {
  const line = (more: Partial<Source>): CredentialWords | null => credentialInWords(googleAccount(more), NOW)

  it("warns that Kuroko holds no credential for an account that was checked or set up before, and says to connect Google again", () => {
    expect(line({ secrets: googleSecrets(false) })).toEqual(SIGNED_IN_LINES.notHeld)
    expect(line({ secrets: googleSecrets(false), configured: true, check: null })).toEqual(SIGNED_IN_LINES.notHeld)
  })

  it("says without a warning that Kuroko does not hold the credential yet, of an account neither checked nor set up", () => {
    expect(line({ secrets: googleSecrets(false), check: null })).toEqual(SIGNED_IN_LINES.notHeldYet)
  })

  it("warns that the saved credential acts as someone else than the account does, and says to connect Google again", () => {
    expect(line({ check: checked(answered(), "other_identity") })).toEqual(SIGNED_IN_LINES.someoneElse)
  })

  // Google drops a grant left unused for six months, and deletes a client left unused as long: only a new client mends the second.
  it("warns that Google refused the credential, and says to connect Google again, with a new client where Google deleted its own", () => {
    expect(line({ check: checked(answered({ problem: "auth_failed" })) })).toEqual(SIGNED_IN_LINES.refused)
  })

  // The sign-in asks for a view of the calendar's events, which Google shows the user as a box that can be unticked.
  it("warns that the box of the calendar's events was left unticked, whatever permission the check names", () => {
    expect(line({ check: checked(answered({ problem: "forbidden", missing: [CALENDAR_SCOPE] })) })).toEqual(SIGNED_IN_LINES.unticked)
    expect(line({ check: checked(answered({ problem: "forbidden" })) })).toEqual(SIGNED_IN_LINES.unticked)
  })

  it("says what it says of any account where nothing is to be replaced: a check under way, none yet, one not made, one that passed", () => {
    expect(line({ checking: true })).toEqual(LINES.checked)
    expect(line({ check: null })).toEqual(LINES.notChecked)
    expect(line({ check: checked(answered(), "unavailable") })).toEqual({
      words: "The last check could not be made (unavailable). Check again in a moment.",
      wrong: true
    })
    expect(line({})).toBeNull()
  })

  it("never has the credential replaced, wherever the account stands", () => {
    const standings: Array<Partial<Source>> = [
      { secrets: googleSecrets(false) },
      { secrets: googleSecrets(false), check: null },
      { check: checked(answered(), "other_identity") },
      { check: checked(answered({ problem: "auth_failed" })) },
      { check: checked(answered({ problem: "forbidden", missing: [CALENDAR_SCOPE] })) },
      { check: checked(answered({ problem: "auth_failed" }), "rate_limited") },
      { configured: true, check: checked(answered({ problem: "auth_failed" })) }
    ]
    const said = standings.map((standing) => line(standing)?.words ?? "")

    expect(said.filter((words) => words === "")).toEqual([])
    expect(said.filter((words) => /replace/i.test(words))).toEqual([])
  })
})

describe("what a row says of a credential offered in place of an account's own", () => {
  it("says that it acts as someone else than the account does", () => {
    expect(candidateInWords(refused("other_identity"))).toBe(
      "The new credential acts as someone else than this account does, so Kuroko kept the old one."
    )
  })

  it("says that the source did not accept it", () => {
    expect(candidateInWords(refused("auth_failed"))).toBe("The source did not accept the new credential, so Kuroko kept the old one.")
  })

  it("says that it may not read what Kuroko needs", () => {
    expect(candidateInWords(refused("forbidden"))).toBe("The new credential may not read what Kuroko needs, so Kuroko kept the old one.")
  })

  it("names any other code, and refused where the core gave none", () => {
    expect(candidateInWords(refused("rate_limited"))).toBe(
      "The new credential could not be checked (rate_limited), so Kuroko kept the old one. Try again in a moment."
    )
    expect(candidateInWords(refused(null))).toBe(
      "The new credential could not be checked (refused), so Kuroko kept the old one. Try again in a moment."
    )
  })

  it("says nothing of a candidate that is being checked or was accepted, nor of none", () => {
    expect(candidateInWords({ candidate: OFFERED })).toBeNull()
    expect(candidateInWords({ candidate: { ...OFFERED, state: "accepted" } })).toBeNull()
    expect(candidateInWords({ candidate: null })).toBeNull()
  })
})

describe("whether an account's word is drawn as a success", () => {
  it("holds for an account that reads with nothing wrong, and for none that is paused, not set up, not the core's own, or whose credential's line is a warning", () => {
    expect(accountIsWell(account(), NOW)).toBe(true)
    // A line that is no warning takes nothing from it.
    expect(accountIsWell(account({ checking: true }), NOW)).toBe(true)
    expect(accountIsWell(account({ check: checked(answered({ expiresAt: at(2026, 12, 7) })) }), NOW)).toBe(true)

    expect(accountIsWell(account({ status: "paused" }), NOW)).toBe(false)
    expect(accountIsWell(account({ status: "error" }), NOW)).toBe(false)
    expect(accountIsWell(account({ configured: false }), NOW)).toBe(false)
    expect(accountIsWell(account({ managed: false }), NOW)).toBe(false)
    expect(accountIsWell(account({ check: checked(answered({ problem: "auth_failed" })) }), NOW)).toBe(false)
    expect(accountIsWell(account({ check: checked(answered(), "rate_limited") }), NOW)).toBe(false)
  })

  // Nothing ever sets up an account a sign-in made, so being set up says nothing of it.
  it("holds for an account a sign-in made while it is connected and nothing is wrong with its credential, set up or not", () => {
    expect(accountIsWell(googleAccount(), NOW)).toBe(true)
    expect(accountIsWell(googleAccount({ configured: true }), NOW)).toBe(true)
    // A line that is no warning takes nothing from it.
    expect(accountIsWell(googleAccount({ check: null }), NOW)).toBe(true)
    expect(accountIsWell(googleAccount({ checking: true }), NOW)).toBe(true)

    expect(accountIsWell(googleAccount({ check: checked(answered({ problem: "auth_failed" })) }), NOW)).toBe(false)
    expect(accountIsWell(googleAccount({ check: checked(answered(), "other_identity") }), NOW)).toBe(false)
    expect(accountIsWell(googleAccount({ secrets: googleSecrets(false) }), NOW)).toBe(false)
    expect(accountIsWell(googleAccount({ check: checked(answered({ problem: "forbidden", missing: [CALENDAR_SCOPE] })) }), NOW)).toBe(false)
    expect(accountIsWell(googleAccount({ check: checked(answered(), "unavailable") }), NOW)).toBe(false)
    expect(accountIsWell(googleAccount({ status: "paused" }), NOW)).toBe(false)
    expect(accountIsWell(googleAccount({ managed: false }), NOW)).toBe(false)
  })
})

describe("what a row says when the core refused something asked of an account", () => {
  it("says that a control does not fit where the account stands, for conflict", () => {
    expect(accountFailureInWords({ code: "conflict" })).toBe(
      "That does not fit where the account stands right now. Look at its row, then try again."
    )
  })

  it("says that the account is gone or not Kuroko's to run, for not_found", () => {
    expect(accountFailureInWords({ code: "not_found" })).toBe("This account is gone, or is not one Kuroko runs.")
  })

  it("says of any other code what the other sections say", () => {
    const others = ERROR_CODES.filter((code) => code !== "conflict" && code !== "not_found")

    expect(accountFailureInWords({ code: "unavailable" })).toBe("Kuroko's core is not running right now. Try again in a moment.")
    expect(accountFailureInWords({ code: "internal" })).toBe("Kuroko couldn't do that (internal). Try again in a moment.")
    expect(others.map((code) => accountFailureInWords({ code }))).toEqual(others.map((code) => failureInWords({ code })))
  })
})

describe("what a row says once a request of it was answered", () => {
  it("says what a request that went well did, where it has words for it, and no failure", async () => {
    expect(await answeredInWords(() => Promise.resolve({ ok: true }), "Asked to read again.")).toEqual({
      failure: null,
      done: "Asked to read again."
    })
    expect(await answeredInWords(() => Promise.resolve({ ok: true }), null)).toEqual({ failure: null, done: null })
  })

  it("says why the core refused, and nothing of what was to be done", async () => {
    const refused = (): Promise<{ ok: false; error: CoreFailure }> => Promise.resolve({ ok: false, error: { code: "conflict" } })

    expect(await answeredInWords(refused, "Saved.")).toEqual({
      failure: "That does not fit where the account stands right now. Look at its row, then try again.",
      done: null
    })
  })

  // The row's buttons are off while a request is under way: one that rejected would leave them off for good.
  it("counts a request that was not carried as internal, and never rejects", async () => {
    const notCarried = (): Promise<{ ok: true }> => Promise.reject(new Error("made-up failure of the bridge"))

    expect(await answeredInWords(notCarried, "Saved.")).toEqual({
      failure: "Kuroko couldn't do that (internal). Try again in a moment.",
      done: null
    })
  })
})

// A row offers what the core answers where the account stands. The core refuses to pause, resume or read an account that is
// not set up, to read one that is paused, and to take a choice until the source's last answer passed. It always takes a check.
describe("the controls of an account's row", () => {
  /** Buttons that are all on, in the order they are named in. */
  const on = (...controls: AccountControl[]): Array<{ control: AccountControl; off: boolean }> =>
    controls.map((control) => ({ control, off: false }))
  const CHECK_OFF = { control: "check", off: true }
  /** The buttons of an account that reads, and of one that rests, before the one that opens the form. */
  const READING = on("check", "pause", "readAgain")
  const RESTING = on("check", "resume")
  const CHOOSE = on("choose")
  /** What every row ends with, wherever its account stands: the replacement is off only while an offered credential is being checked. */
  const LAST = on("replace", "remove")
  const REPLACE_OFF = { control: "replace", off: true }
  /** The buttons of an account that is not set up. */
  const NOT_SET_UP = on("check", "replace", "remove")

  it("offers nothing to an account the core does not run", () => {
    // The meetings Kuroko keeps, and a workspace that was loaded from a folder.
    expect(accountControls(source("meetings", { source: "meeting", label: "Meetings", status: "paused" }))).toBeNull()
    expect(accountControls(source("fixture-small", { label: "small", events: 54, chunks: 33 }))).toBeNull()
    // Whatever else is listed of it.
    expect(accountControls(account({ managed: false }))).toBeNull()
  })

  it("offers the check, and nothing that reads or rests it, to an account that is not set up, whether its check passed or not", () => {
    const notSetUp = (check: Source["check"]): unknown => accountControls(account({ configured: false, check }))

    expect(notSetUp(null)).toEqual({ buttons: NOT_SET_UP, choosing: false })
    expect(notSetUp(checked())).toEqual({ buttons: NOT_SET_UP, choosing: true })
    expect(notSetUp(checked(answered({ problem: "auth_failed" })))).toEqual({ buttons: NOT_SET_UP, choosing: false })
    expect(notSetUp(checked(null, "unavailable"))).toEqual({ buttons: NOT_SET_UP, choosing: false })
    // The core lets no account rest before it is set up, and refuses to resume one that is not, however it is listed.
    expect(accountControls(account({ configured: false, status: "paused" }))).toEqual({ buttons: NOT_SET_UP, choosing: true })
  })

  it("offers pause and read again to an account that reads, and resume in their place to one that is paused", () => {
    expect(accountControls(account())).toEqual({ buttons: [...READING, ...CHOOSE, ...LAST], choosing: false })
    expect(accountControls(account({ status: "paused" }))).toEqual({ buttons: [...RESTING, ...CHOOSE, ...LAST], choosing: false })
    // Nothing writes this status, and the core reads an account that has it as it reads a connected one.
    expect(accountControls(account({ status: "error" }))).toEqual({ buttons: [...READING, ...CHOOSE, ...LAST], choosing: false })
  })

  // Without it a team added since, a check that could not be made and a credential that reads nothing yet have no way on.
  it.each<[string, Source["check"], boolean]>([
    ["passed", checked(), true],
    ["the source refused", checked(answered({ problem: "auth_failed" })), false],
    ["found a permission missing", checked(answered({ problem: "forbidden", missing: ["issues"] })), false],
    ["could not be made", checked(answered(), "rate_limited"), true],
    ["named somebody else than the account acts as", checked(answered(), "other_identity"), true]
  ])("offers the check after a check that %s", (_how, check, passed) => {
    const choose = passed ? CHOOSE : []

    expect(accountControls(account({ check }))).toEqual({ buttons: [...READING, ...choose, ...LAST], choosing: false })
    expect(accountControls(account({ check, status: "paused" }))).toEqual({ buttons: [...RESTING, ...choose, ...LAST], choosing: false })
  })

  it("has the check off while a check is under way or due, of the account's own credential or of one offered in its place", () => {
    const checking = (more: Partial<Source> = {}): unknown => accountControls(account({ checking: true, ...more }))

    expect(checking()).toEqual({ buttons: [CHECK_OFF, ...on("pause", "readAgain", "choose"), ...LAST], choosing: false })
    expect(checking({ status: "paused" })).toEqual({ buttons: [CHECK_OFF, ...on("resume", "choose"), ...LAST], choosing: false })
    expect(checking({ configured: false, check: null })).toEqual({ buttons: [CHECK_OFF, ...LAST], choosing: false })
    expect(checking({ candidate: OFFERED })).toEqual({
      buttons: [CHECK_OFF, ...on("pause", "readAgain", "choose"), REPLACE_OFF, ...on("remove")],
      choosing: false
    })
  })

  // An offer whose check failed for good is listed as being checked until a check is asked for again, and only a row can ask.
  it("leaves the check on for an offered credential that is listed as being checked while no check is under way", () => {
    const offered = (candidate: Source["candidate"]): unknown => accountControls(account({ candidate }))

    expect(offered(OFFERED)).toEqual({ buttons: [...READING, ...CHOOSE, REPLACE_OFF, ...on("remove")], choosing: false })
    expect(offered(refused("auth_failed").candidate)).toEqual({ buttons: [...READING, ...CHOOSE, ...LAST], choosing: false })
    expect(offered({ ...OFFERED, state: "accepted" })).toEqual({ buttons: [...READING, ...CHOOSE, ...LAST], choosing: false })
  })

  it("adds choose for an account that is set up and whose last answer passed, and not after auth_failed or forbidden", () => {
    const setUp = (check: Source["check"], status: Source["status"] = "connected"): unknown => accountControls(account({ check, status }))

    expect(setUp(checked())).toEqual({ buttons: [...READING, ...CHOOSE, ...LAST], choosing: false })
    expect(setUp(checked(), "paused")).toEqual({ buttons: [...RESTING, ...CHOOSE, ...LAST], choosing: false })
    expect(setUp(checked(answered({ problem: "auth_failed" })))).toEqual({ buttons: [...READING, ...LAST], choosing: false })
    expect(setUp(checked(answered({ problem: "forbidden" })))).toEqual({ buttons: [...READING, ...LAST], choosing: false })
    expect(setUp(checked(answered({ problem: "forbidden" })), "paused")).toEqual({ buttons: [...RESTING, ...LAST], choosing: false })
    // A source that has answered no check has passed none.
    expect(setUp(checked(null, "unavailable"))).toEqual({ buttons: [...READING, ...LAST], choosing: false })
    expect(setUp(null)).toEqual({ buttons: [...READING, ...LAST], choosing: false })
  })

  it("has the form there without being asked for an account that passed and reads nothing yet, and offers no button for it", () => {
    const notSetUp = (check: Source["check"]): unknown => accountControls(account({ configured: false, check }))

    expect(notSetUp(checked())).toEqual({ buttons: NOT_SET_UP, choosing: true })
    // What the last check offered is what the form lists, also where it offered nothing.
    expect(notSetUp(checked(answered({ containers: [{ id: "team", name: "Team", visibility: "private" }] })))).toEqual({
      buttons: NOT_SET_UP,
      choosing: true
    })
    expect(notSetUp(checked(answered({ problem: "forbidden" })))).toEqual({ buttons: NOT_SET_UP, choosing: false })
    expect(notSetUp(null)).toEqual({ buttons: NOT_SET_UP, choosing: false })
  })

  // The source's last answer stays beside a check that could not be made, and the core goes by the answer.
  it("keeps choose beside a later check that could not be made", () => {
    const later = checked(answered(), "rate_limited")

    expect(accountControls(account({ check: later }))).toEqual({ buttons: [...READING, ...CHOOSE, ...LAST], choosing: false })
    expect(accountControls(account({ check: later, configured: false }))).toEqual({ buttons: NOT_SET_UP, choosing: true })
    expect(accountControls(account({ check: checked(answered({ problem: "auth_failed" }), "rate_limited") }))).toEqual({
      buttons: [...READING, ...LAST],
      choosing: false
    })
  })

  // The core refuses to confirm a held sweep while its account is paused.
  it("offers the confirmation while a stream's sweep is held, and has it off while the account is paused", () => {
    const streams = [listedStream("issues:eng"), listedStream("issues:ops", { sweepHeld: HELD_SWEEP })]

    expect(accountControls(account({ streams }))).toEqual({
      buttons: [...READING, ...on("confirmSweep"), ...CHOOSE, ...LAST],
      choosing: false
    })
    expect(accountControls(account({ streams, status: "paused" }))).toEqual({
      buttons: [...RESTING, { control: "confirmSweep", off: true }, ...CHOOSE, ...LAST],
      choosing: false
    })
  })

  it("does not offer it for an account with no held sweep, or one the core does not run", () => {
    const givenUp = listedStream("issues:ops", { sweepFailed: GIVEN_UP_SWEEP })

    expect(accountControls(account({ streams: [listedStream("issues:eng"), givenUp] }))).toEqual({
      buttons: [...READING, ...CHOOSE, ...LAST],
      choosing: false
    })
    expect(accountControls(account({ managed: false, streams: [listedStream("issues:ops", { sweepHeld: HELD_SWEEP })] }))).toBeNull()
  })

  // The core takes one offer at a time, and refuses the next until it has settled the one before.
  it("always offers to replace the credential of an account the core runs, and has it off while an offered one is being checked", () => {
    const standings: Array<[Partial<Source>, boolean]> = [
      [{}, false],
      [{ status: "paused" }, false],
      [{ status: "error" }, false],
      [{ configured: false, check: null }, false],
      [{ configured: false, check: null, secrets: NOT_HELD }, false],
      [{ checking: true }, false],
      [{ check: checked(answered({ problem: "auth_failed" })) }, false],
      [{ check: checked(null, "unavailable") }, false],
      // An offer the core has settled stands in the listing until the next one, and is in no one's way.
      [refused("other_identity"), false],
      [{ candidate: { ...OFFERED, state: "accepted" } }, false],
      [{ candidate: OFFERED }, true],
      [{ candidate: OFFERED, checking: true }, true],
      [{ candidate: OFFERED, status: "paused" }, true],
      [{ candidate: OFFERED, configured: false, check: null }, true]
    ]
    const rows = standings.map(([standing]) => accountControls(account(standing))?.buttons ?? [])

    expect(rows.map((buttons) => buttons.filter(({ control }) => control === "replace"))).toEqual(
      standings.map(([, off]) => [{ control: "replace", off }])
    )
    // It stands before the removal, which is the last.
    expect(rows.map((buttons) => buttons.at(-2)?.control)).toEqual(standings.map(() => "replace"))
  })

  // The core removes an account it runs wherever that account stands, so nothing in a listing takes the button away.
  it("always offers to remove an account the core runs, and never has it off", () => {
    const standings: Array<Partial<Source>> = [
      {},
      { status: "paused" },
      { status: "error" },
      { configured: false, check: null },
      { configured: false, check: null, secrets: NOT_HELD },
      { checking: true },
      { candidate: OFFERED },
      { candidate: OFFERED, checking: true },
      refused("other_identity"),
      { check: checked(answered({ problem: "auth_failed" })) },
      { check: checked(null, "unavailable") }
    ]
    const removes = standings.map((standing) => accountControls(account(standing))?.buttons.filter(({ control }) => control === "remove"))

    expect(removes).toEqual(standings.map(() => [{ control: "remove", off: false }]))
    expect(standings.map((standing) => accountControls(account(standing))?.buttons.at(-1)?.control)).toEqual(standings.map(() => "remove"))
  })

  // The core and the shell refuse an account a sign-in made a choice, a rest, a read now and a credential in its grant's place.
  it("offers an account a sign-in made the check and the removal alone, wherever it stands, and never has the form there", () => {
    const standings: Array<Partial<Source>> = [
      {},
      { check: null },
      { check: checked(answered({ problem: "auth_failed" })) },
      { check: checked(answered({ problem: "forbidden", missing: [CALENDAR_SCOPE] })) },
      { check: checked(answered(), "rate_limited") },
      { check: checked(answered(), "other_identity") },
      { secrets: googleSecrets(false) },
      { configured: true },
      { status: "paused" },
      { candidate: OFFERED }
    ]

    expect(standings.map((standing) => accountControls(googleAccount(standing)))).toEqual(
      standings.map(() => ({ buttons: on("check", "remove"), choosing: false }))
    )
  })

  it("has the check of an account a sign-in made off while a check is under way or due, and the removal on", () => {
    expect(accountControls(googleAccount({ checking: true }))).toEqual({ buttons: [CHECK_OFF, ...on("remove")], choosing: false })
    expect(accountControls(googleAccount({ checking: true, check: null }))).toEqual({
      buttons: [CHECK_OFF, ...on("remove")],
      choosing: false
    })
  })

  // The core takes no secret for a source with no slot: a folder is chosen again by being added again.
  it("draws no replace control for an account that keeps no secret", () => {
    expect(accountControls(folder())).toEqual({ buttons: [...READING, ...CHOOSE, ...on("remove")], choosing: false })
    expect(accountControls(folder({ status: "paused" }))).toEqual({ buttons: [...RESTING, ...CHOOSE, ...on("remove")], choosing: false })
    expect(accountControls(folder({ configured: false }))).toEqual({ buttons: on("check", "remove"), choosing: true })
    expect(accountControls(folder({ configured: false, check: null, checking: true }))).toEqual({
      buttons: [CHECK_OFF, ...on("remove")],
      choosing: false
    })
  })

  it("offers nothing to an account of Google the core does not run", () => {
    expect(accountControls(googleAccount({ managed: false }))).toBeNull()
  })

  // Every source whose credential is pasted has the row the tests above draw for the fixture's.
  it("draws the row of an account of Linear as of any source whose credential is pasted", () => {
    const linear = (more: Partial<Source> = {}): unknown =>
      accountControls(account({ source: "linear", secrets: [{ slot: "apiKey", held: true }], ...more }))

    expect(linear()).toEqual({ buttons: [...READING, ...CHOOSE, ...LAST], choosing: false })
    expect(linear({ status: "paused" })).toEqual({ buttons: [...RESTING, ...CHOOSE, ...LAST], choosing: false })
    expect(linear({ configured: false })).toEqual({ buttons: NOT_SET_UP, choosing: true })
    expect(linear({ configured: false, check: null })).toEqual({ buttons: NOT_SET_UP, choosing: false })
    expect(linear({ check: checked(answered({ problem: "auth_failed" })) })).toEqual({ buttons: [...READING, ...LAST], choosing: false })
    expect(linear({ checking: true, candidate: OFFERED })).toEqual({
      buttons: [CHECK_OFF, ...on("pause", "readAgain", "choose"), REPLACE_OFF, ...on("remove")],
      choosing: false
    })
  })
})

// The row's one control confirms every held sweep of its account, each by the time the list gave it.
describe("what the row's confirmation of the held sweeps asks", () => {
  const REFUSED: { ok: false; error: CoreFailure } = { ok: false, error: { code: "conflict", messageKey: "errors.madeUp" } }

  /** A confirmation that notes each sweep it is asked for, and refuses the one of the stream named: done for any other. */
  function confirming(refusedFor?: string) {
    const asked: Array<MethodParams<"sources.confirmSweep">> = []
    const confirm: ConfirmSweep = (sweep) => {
      asked.push(sweep)
      return Promise.resolve(sweep.stream === refusedFor ? REFUSED : { ok: true })
    }
    return { asked, confirm }
  }

  it("asks for each held stream in the list's order, with the time the list gave, and for no other stream", async () => {
    const { asked, confirm } = confirming()
    const held = account({
      streams: [
        listedStream("issues:web", { sweepHeld: { at: at(2026, 12, 6, 3, 1), missing: 30, of: 40 } }),
        listedStream("issues:eng"),
        listedStream("issues:app", { sweepFailed: GIVEN_UP_SWEEP }),
        listedStream("issues:ops", { sweepHeld: HELD_SWEEP })
      ]
    })

    expect(await confirmHeldSweeps(confirm, held)).toStrictEqual({ ok: true })
    expect(asked).toStrictEqual([
      { accountId: held.accountId, stream: "issues:web", at: at(2026, 12, 6, 3, 1) },
      { accountId: held.accountId, stream: "issues:ops", at: HELD_SWEEP.at }
    ])
  })

  it("answers the first refusal and asks no more", async () => {
    const { asked, confirm } = confirming("issues:eng")
    const held = account({
      streams: ["issues:web", "issues:eng", "issues:ops"].map((stream) => listedStream(stream, { sweepHeld: HELD_SWEEP }))
    })

    expect(await confirmHeldSweeps(confirm, held)).toStrictEqual(REFUSED)
    expect(asked.map(({ stream }) => stream)).toEqual(["issues:web", "issues:eng"])
  })

  it("answers done for an account with no held sweep, having asked nothing", async () => {
    const { asked, confirm } = confirming()
    const givenUp = listedStream("issues:ops", { sweepFailed: GIVEN_UP_SWEEP })

    expect(await confirmHeldSweeps(confirm, account({ streams: [listedStream("issues:eng"), givenUp] }))).toStrictEqual({ ok: true })
    expect(await confirmHeldSweeps(confirm, account())).toStrictEqual({ ok: true })
    expect(asked).toEqual([])
  })
})

describe("what a row asks before its account is removed", () => {
  it("says before a removal what goes with the account and when, where a copy stays until Kuroko replaces it, and that nothing changes at the source", () => {
    const asked = removalInWords({ source: "linear", label: "Made-up tracker", secrets: [{ slot: "apiKey", held: true }] })

    expect(asked).toBe(
      "Remove Made-up tracker? What Kuroko read from it leaves search at once and is removed from Kuroko's database in the background, and an answer that quoted it loses those words as that happens, moments later. Its credential is dropped from this Mac. Kuroko's backups made before now still hold what was read until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it. Nothing changes at the source."
    )
    // A row's removal is all that is promised: nothing is said of what the database file's bytes still hold.
    expect(asked).not.toMatch(/everything|for good|erase/i)
  })

  // Removing an account a sign-in made revokes its grant at Google, the one request of Kuroko's that changes anything at a source.
  it("says of an account a sign-in made that its calendar rows go at once, where a copy can stay, and that Kuroko asks Google to end its access", () => {
    const asked = removalInWords({ source: "google", label: "Made-up calendar", secrets: googleSecrets(true) })

    expect(asked).toBe(
      "Remove Made-up calendar? Kuroko erases its calendar rows at once, drops its credential from this Mac and asks Google to end Kuroko's access. Kuroko's backups made before now still hold calendar rows until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it."
    )
    expect(asked).not.toMatch(/Nothing changes at the source/)
  })

  // The core asks Google to revoke a grant only with its three secrets, so the user alone can end one whose secrets it lacks.
  it("says of an account a sign-in made whose credential Kuroko does not hold, a secret of three or all of them, that Kuroko cannot ask Google to end its access, and where the user ends it", () => {
    const lacking = SOURCE_SECRET_SLOTS.google.map((missing) =>
      googleSecrets(true).map((held) => ({ ...held, held: held.slot !== missing }))
    )

    expect(
      [...lacking, googleSecrets(false)].map((secrets) => removalInWords({ source: "google", label: "Made-up calendar", secrets }))
    ).toEqual(
      Array(4).fill(
        "Remove Made-up calendar? Kuroko erases its calendar rows at once and drops its credential from this Mac. It cannot ask Google to end Kuroko's access, since it holds no credential for this account right now: remove Kuroko under your Google Account's third-party access. Kuroko's backups made before now still hold calendar rows until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it."
      )
    )
  })

  // A label is the user's own text, and is put into the sentence as it is.
  it("names the account by its label as it was typed, also where the label reads like a placeholder", () => {
    const label = "{label} & <b>co</b>"

    const linear = removalInWords({ source: "linear", label, secrets: [] })
    const google = removalInWords({ source: "google", label, secrets: googleSecrets(true) })

    expect(linear.startsWith(`Remove ${label}? What Kuroko read from it leaves search `)).toBe(true)
    expect(google.startsWith(`Remove ${label}? Kuroko erases its calendar rows `)).toBe(true)
    expect(
      removalInWords({ source: "localfs", label, secrets: [] }).startsWith(`Remove ${label}? What Kuroko read from it leaves search `)
    ).toBe(true)
  })

  // A folder's account keeps no credential, and the files in the folder are the user's own.
  it("says before a folder's removal what goes with it and where a copy can stay, and that nothing changes in the folder", () => {
    const asked = removalInWords(folder({ label: "Team notes" }))

    expect(asked).toBe(
      "Remove Team notes? What Kuroko read from it leaves search at once and is removed from Kuroko's database in the background, and an answer that quoted it loses those words as that happens, moments later. Kuroko's backups made before now still hold what was read until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it. Nothing changes in the folder."
    )
    expect(asked).not.toMatch(/credential|everything|for good|erase/i)
  })
})

describe("what the row of an account a sign-in made says of when it is read", () => {
  it("says that its calendar is read only while the brief or the cue asks for it", () => {
    expect(whenReadInWords({ source: "google" })).toBe("Its calendar is read only while the meeting brief or the cue is on.")
  })

  // Their streams say when each was last read, and a source the core does not run is read by nobody.
  it("says nothing of an account of any other source", () => {
    const others = [...SOURCE_NAMES.filter((name) => name !== "google"), "meeting"]

    expect(others.map((source) => whenReadInWords({ source }))).toEqual(others.map(() => null))
  })
})

describe("the secrets a form sends", () => {
  it("takes the blanks around a paste off each secret", () => {
    expect(typedSecrets(["token"], { token: "  made-up-token \n" })).toEqual({ token: "made-up-token" })
    // What stands inside a secret is the secret's own.
    expect(typedSecrets(["token"], { token: "\tmade-up token " })).toEqual({ token: "made-up token" })
  })

  it("is one for each slot of the form, in the slots' order, and none that was typed under another", () => {
    const typed = { privateKey: "made-up-private-key", appId: " made-up-app-id", token: "made-up-token" }

    const secrets = typedSecrets(["appId", "privateKey"], typed)

    expect(secrets).toEqual({ appId: "made-up-app-id", privateKey: "made-up-private-key" })
    expect(Object.keys(secrets ?? {})).toEqual(["appId", "privateKey"])
  })

  it("is nothing while a slot is empty or blank, and for no slot at all", () => {
    expect(typedSecrets(["token"], {})).toBeNull()
    expect(typedSecrets(["token"], { token: "" })).toBeNull()
    expect(typedSecrets(["token"], { token: " \n\t" })).toBeNull()
    expect(typedSecrets(["appId", "privateKey"], { appId: "made-up-app-id", privateKey: "  " })).toBeNull()
    expect(typedSecrets(["appId", "privateKey"], { privateKey: "made-up-private-key" })).toBeNull()
    expect(typedSecrets([], {})).toBeNull()
    expect(typedSecrets([], { token: "made-up-token" })).toBeNull()
  })

  // What a form sends is held to the protocol's schema by the shell: a secret as it was pasted would be refused there.
  it("is a credential the protocol takes", () => {
    const secrets = typedSecrets(["token"], { token: "  made-up-token \n" })

    expect(METHODS["sources.replaceCredential"].params.shape.secrets.parse(secrets)).toEqual({ token: "made-up-token" })
  })
})

describe("what a new account is called", () => {
  it("is what was typed without the blanks around it, and the source's name as its maker writes it when nothing was", () => {
    expect(typedLabel("  Made-up tracker \n", "fixture")).toBe("Made-up tracker")
    expect(typedLabel("fixture", "fixture")).toBe("fixture")
    // The core would name the account after the source as the protocol writes it.
    expect(typedLabel("", "fixture")).toBe("Fixture")
    expect(typedLabel(" \n\t", "fixture")).toBe("Fixture")
  })

  it("is a label the protocol takes, whatever was typed within the field's 100 characters", () => {
    const labels = ["", "   ", "L".repeat(100), ` ${"L".repeat(98)} `].map((typed) => typedLabel(typed, "fixture"))

    expect(labels).toEqual(["Fixture", "Fixture", "L".repeat(100), "L".repeat(98)])
    expect(labels.map((label) => METHODS["sources.connect"].params.shape.label.parse(label))).toEqual(labels)
  })

  it("is typed into a field that takes 100 characters, the most the protocol takes as a label: not 101", () => {
    const label = METHODS["sources.connect"].params.shape.label

    expect(MOST_LABEL_CHARACTERS).toBe(100)
    expect(label.safeParse("L".repeat(MOST_LABEL_CHARACTERS)).success).toBe(true)
    expect(label.safeParse("L".repeat(MOST_LABEL_CHARACTERS + 1)).success).toBe(false)
  })

  // The shell names a folder's account after the folder when it is sent no name: the kind's name would call it "A folder".
  it("is sent for a folder only where a name was typed, without the blanks around it, so the shell can name it after the folder", () => {
    const requests = ["  Harbour notes \n", "", " \n\t", "L".repeat(100)].map(folderRequest)

    expect(requests).toEqual([{ label: "Harbour notes" }, {}, {}, { label: "L".repeat(100) }])
    // What the shell holds a window's request for a folder to: a name the protocol takes, and nothing else.
    const taken = METHODS["sources.connect"].params.pick({ label: true })
    expect(requests.map((request) => taken.parse(request))).toEqual(requests)
  })
})

describe("what a form does once the shell answered", () => {
  it("empties the fields and asks for a check once a source was connected, and does neither after a refusal", () => {
    expect(afterReply({ ok: true, accountId: "01JABCDEFGHJKMNPQRSTVWXYZ0" })).toEqual({ emptied: true, check: true })
    // What was typed stays in the form, to be sent again.
    expect(afterReply({ ok: false, message: "The credential was not saved: a made-up reason." })).toEqual({ emptied: false, check: false })
    expect(afterReply({ ok: false, error: { code: "unavailable" } })).toEqual({ emptied: false, check: false })
  })

  it("asks for a check after a replacement only for an account no check had named anybody for, and empties the fields for every answer that is ok and for none that is not", () => {
    const nobody = { identity: null }
    const somebody = { identity: { ref: "scripted:user:scripted", name: "Scripted Person" } }
    const notSaved = "The credential was not saved: a made-up reason."
    const taken: SourceCredentialReply[] = [
      { ok: true, saved: true, inUse: true },
      { ok: true, saved: true, inUse: false },
      { ok: true, saved: false, message: notSaved }
    ]
    const notTaken: SourceCredentialReply[] = [
      { ok: false, refused: "other_identity" },
      { ok: false, message: notSaved },
      { ok: false, error: { code: "unavailable" } }
    ]

    // A credential that was set again was shown to no source yet.
    expect(taken.map((reply) => afterReply(reply, nobody))).toEqual(taken.map(() => ({ emptied: true, check: true })))
    // The core checked an offer itself before it took it.
    expect(taken.map((reply) => afterReply(reply, somebody))).toEqual(taken.map(() => ({ emptied: true, check: false })))
    for (const replaced of [nobody, somebody]) {
      expect(notTaken.map((reply) => afterReply(reply, replaced))).toEqual(notTaken.map(() => ({ emptied: false, check: false })))
    }
  })

  // The client stays in the form after a sign-in that made no account, to be sent again: no account is there to check.
  it("empties the fields and asks for a check once Google's sign-in connected an account, and does neither after one that connected none", () => {
    const accountId = "01JABCDEFGHJKMNPQRSTVWXYZ0"

    expect(afterReply({ ok: true, accountId })).toEqual({ emptied: true, check: true })
    expect(afterReply({ ok: true, accountId, notice: "Made-up words of the shell's notice." })).toEqual({ emptied: true, check: true })
    expect(SIGN_IN_FAILURES.map((signIn) => afterReply({ ok: false, signIn }))).toEqual(
      SIGN_IN_FAILURES.map(() => ({ emptied: false, check: false }))
    )
  })
})

// The answer comes once, when the shell has it: of a credential that is in use and not saved the listing says nothing later.
describe("what became of a credential handed over in place of an account's own", () => {
  const NOT_SEALED =
    "The credential was not saved: Kuroko could not seal it with the macOS Keychain. Unlock your keychain and let Kuroko use it, then try again."
  const refusedAs = (refused: string): CredentialWords => credentialReplyInWords({ ok: false, refused })

  it("says that one the core uses and the vault holds is in use and saved", () => {
    expect(credentialReplyInWords({ ok: true, saved: true, inUse: true })).toEqual({
      words: "The new credential is in use and saved.",
      wrong: false
    })
  })

  it("says of one that is saved and may not be in use to quit Kuroko and open it again, as a warning", () => {
    expect(credentialReplyInWords({ ok: true, saved: true, inUse: false })).toEqual({
      words:
        "The new credential is saved. Kuroko's core was started again while it was being saved and may still use the old one: quit Kuroko and open it again.",
      wrong: true
    })
  })

  it("says not saved once of one that is in use and not saved", () => {
    const said = credentialReplyInWords({ ok: true, saved: false, message: NOT_SEALED })

    // The vault's words follow, and they are the ones that say it.
    expect(said).toEqual({ words: `The new credential is in use until Kuroko next starts. ${NOT_SEALED}`, wrong: true })
    expect(said.words.match(/not saved/g)).toHaveLength(1)
  })

  it("says that one of somebody else was not taken", () => {
    expect(refusedAs("other_identity")).toEqual({
      words: "The new credential acts as someone else than this account does, so Kuroko kept the old one.",
      wrong: true
    })
  })

  it("says that one the source did not accept was not taken", () => {
    expect(refusedAs("auth_failed")).toEqual({
      words: "The source did not accept the new credential, so Kuroko kept the old one.",
      wrong: true
    })
  })

  it("says that one that may not read what Kuroko needs was not taken", () => {
    expect(refusedAs("forbidden")).toEqual({
      words: "The new credential may not read what Kuroko needs, so Kuroko kept the old one.",
      wrong: true
    })
  })

  it("names any other code its check ended with, and refused where the core gave none", () => {
    expect(refusedAs("rate_limited")).toEqual({
      words: "The new credential could not be checked (rate_limited), so Kuroko kept the old one. Try again in a moment.",
      wrong: true
    })
    expect(refusedAs("refused")).toEqual({
      words: "The new credential could not be checked (refused), so Kuroko kept the old one. Try again in a moment.",
      wrong: true
    })
  })

  // A row says the same of an offer the listing holds as refused, so each sentence reads right in both places.
  it("says of a refused one what the row says of it from the listing", () => {
    const problems = ["other_identity", "auth_failed", "forbidden", "rate_limited", "refused"]

    expect(problems.map((problem) => refusedAs(problem).words)).toEqual(problems.map((problem) => candidateInWords(refused(problem))))
  })

  it("says of no refusal that the old credential was lost", () => {
    const refusals = ["other_identity", "auth_failed", "forbidden", "rate_limited", "secret_not_held", "refused"].map(refusedAs)

    expect(refusals.filter(({ words }) => !/, so Kuroko kept the old one\.( Try again in a moment\.)?$/.test(words))).toEqual([])
  })

  it("says the shell's own words as they are", () => {
    expect(credentialReplyInWords({ ok: false, message: NOT_SEALED })).toEqual({ words: NOT_SEALED, wrong: true })
  })

  it("says a refusal of the core's as the row says it", () => {
    const said = (code: (typeof ERROR_CODES)[number]): CredentialWords => credentialReplyInWords({ ok: false, error: { code } })

    // While the shell is replacing that account's credential already, or the core checks another client's offer.
    expect(said("conflict")).toEqual({
      words: "That does not fit where the account stands right now. Look at its row, then try again.",
      wrong: true
    })
    expect(said("unavailable")).toEqual({ words: "Kuroko's core is not running right now. Try again in a moment.", wrong: true })
    expect(ERROR_CODES.map(said)).toEqual(ERROR_CODES.map((code) => ({ words: accountFailureInWords({ code }), wrong: true })))
  })
})

describe("what the form that adds a source says", () => {
  it("says what connecting a source sends, and to whom", () => {
    expect(connectingInWords()).toBe(
      "Connecting a source sends the title and text of each item it reads to your embedding provider, and excerpts to your answer model, and to the model that checks its lines, when you ask a question. Its comments, messages and documents, but no direct message, also go to the model that serves Reading for search, excerpt by excerpt, to list what each settles, and the sentences it lists go to your embedding provider too."
    )
  })

  it("says why a source was not connected: the shell's own words as they are, and a refusal of the core's as the row says it", () => {
    const notSealed =
      "The credential was not saved: Kuroko could not seal it with the macOS Keychain. Unlock your keychain and let Kuroko use it, then try again."

    expect(connectFailureInWords({ ok: false, message: notSealed })).toBe(notSealed)
    expect(connectFailureInWords({ ok: false, error: { code: "unavailable" } })).toBe(
      "Kuroko's core is not running right now. Try again in a moment."
    )
    expect(connectFailureInWords({ ok: false, error: { code: "internal" } })).toBe(
      "Kuroko couldn't do that (internal). Try again in a moment."
    )
    expect(ERROR_CODES.map((code) => connectFailureInWords({ ok: false, error: { code } }))).toEqual(
      ERROR_CODES.map((code) => accountFailureInWords({ code }))
    )
  })

  // Google holds the grant it made whatever came of the account, and only the user can end it there.
  it("says of a connection that failed after Google made its grant why, kept as it was, and that Kuroko stays listed at Google until the user removes it there", () => {
    const notSealed =
      "The credential was not saved: Kuroko could not seal it with the macOS Keychain. Unlock your keychain and let Kuroko use it, then try again."

    expect(connectFailureInWords({ ok: false, granted: true, error: { code: "unavailable" } })).toBe(
      "Kuroko's core is not running right now. Try again in a moment. Kuroko stays listed under your Google Account's third-party access until you remove it there."
    )
    expect(connectFailureInWords({ ok: false, granted: true, message: notSealed })).toBe(
      `${notSealed} Kuroko stays listed under your Google Account's third-party access until you remove it there.`
    )
  })

  it("says why Google's sign-in connected nothing in the words of the way it ended", () => {
    expect(SIGN_IN_FAILURES.map((signIn) => connectFailureInWords({ ok: false, signIn }))).toEqual(
      SIGN_IN_FAILURES.map(signInFailureInWords)
    )
  })
})

// Nothing Google said reaches the window: the shell names how a sign-in ended by a code, which the form has words for.
describe("what the form that connects Google says of a sign-in that connected nothing", () => {
  it.each(SIGN_IN_FAILURES)("says of %s what happened, that nothing was connected, and what to do next", (signIn) => {
    expect(signInFailureInWords(signIn)).toBe(SIGN_IN_WORDS[signIn])
  })

  // With another account active in the browser, Google shows its error there and sends nothing back: the shell sees the limit alone.
  it("names first, of a sign-in that ran out of time, another Google account in the browser, and only then a slow consent", () => {
    const words = signInFailureInWords("timed_out")

    expect(words.indexOf("another Google account")).toBeGreaterThan(-1)
    expect(words.indexOf("another Google account")).toBeLessThan(words.indexOf("allow Kuroko within five minutes"))
  })

  // After Allow, Google holds a grant that Kuroko never stored, so only the user can end it at Google.
  it("says where Kuroko stays listed at Google after Allow, of an ending that can come after it, and of no other", () => {
    const listed = SIGN_IN_FAILURES.filter((signIn) => signInFailureInWords(signIn).endsWith(STILL_LISTED))

    expect(listed).toEqual(["no_calendar", "unavailable", "bad_response"])
  })

  it("says to check the client's ID and secret where Google refused the sign-in", () => {
    expect(signInFailureInWords("refused")).toContain("Check that the client ID and secret are the ones in your client's JSON file")
  })

  it("says of every ending that nothing was connected, in a sentence of its own", () => {
    const words = SIGN_IN_FAILURES.map(signInFailureInWords)

    expect(words.filter((said) => !said.includes(", so nothing was connected."))).toEqual([])
    expect(new Set(words).size).toBe(SIGN_IN_FAILURES.length)
  })
})

describe("the consent the form that adds a source asks for", () => {
  /** A made-up source whose terms ask for the user's consent before anything of it is collected. */
  const ASKING: SourceKind = {
    name: "Made-up notes",
    offered: true,
    signsIn: false,
    containers: "notebooks",
    secrets: { token: "made-up token" },
    credential: "Make a made-up token that can only read.",
    notice: { text: "Kuroko copies the made-up notes you choose to this Mac.", agreement: "I agree that Kuroko reads them." },
    since: true
  }
  const TYPED = { token: "made-up-token" }

  it("lets the form send for a source with a notice only once every secret is typed and the box is ticked", () => {
    expect(mayAdd(ASKING, TYPED, true)).toBe(true)
    expect(mayAdd(ASKING, TYPED, false)).toBe(false)
    expect(mayAdd(ASKING, null, true)).toBe(false)
    expect(mayAdd(ASKING, null, false)).toBe(false)
  })

  it("lets the form send for a source with no notice once every secret is typed, whether a box was ticked or not", () => {
    const linear = sourceKind("linear")

    expect(linear?.notice).toBeUndefined()
    expect(mayAdd(linear, { apiKey: "made-up-key" }, false)).toBe(true)
    expect(mayAdd(linear, { apiKey: "made-up-key" }, true)).toBe(true)
    expect(mayAdd(linear, null, false)).toBe(false)
    expect(mayAdd(linear, null, true)).toBe(false)
    // A source the panel has no words for has no notice either; its form has no field, so it never holds every secret.
    expect(mayAdd(undefined, TYPED, false)).toBe(true)
  })

  // So the box never outlives the credential it was ticked for: each is emptied wherever the other is.
  it("starts the form, and starts it again, with nothing typed and nothing ticked, in an entry of its own each time", () => {
    const first = emptyEntry()
    const second = emptyEntry()

    expect(first).toStrictEqual({ typed: {}, agreed: false })
    expect(second).toStrictEqual(first)
    expect(second).not.toBe(first)
    expect(second.typed).not.toBe(first.typed)
  })

  // Notion's developer terms ask for the user's consent before anything of a workspace is collected.
  it("is asked by Notion alone of the sources the protocol lists", () => {
    expect(SOURCE_NAMES.filter((name) => sourceKind(name)?.notice !== undefined)).toEqual(["notion"])
  })

  it("lets the form send for Notion only once its token is typed and the box is ticked", () => {
    const notion = sourceKind("notion")

    expect(mayAdd(notion, TYPED, false)).toBe(false)
    expect(mayAdd(notion, TYPED, true)).toBe(true)
    expect(mayAdd(notion, null, true)).toBe(false)
  })

  it("says Notion's notice and what the box agrees to, each in sentences of its own", () => {
    const notice = sourceKind("notion")?.notice

    expect([notice?.text, notice?.agreement].filter((said) => said === undefined || !/^[A-Z].*\.$/.test(said))).toEqual([])
    expect(notice?.text).not.toBe(notice?.agreement)
  })

  it("names every model provider Notion's pages go to", () => {
    expect(sourceKind("notion")?.notice?.text).toContain(
      "It sends that text to the model that serves Reading for search, excerpt by excerpt, to list what each settles, that text with the sentences listed to your embedding provider, and excerpts of it to your answer model, and to the model that checks its lines, when you ask."
    )
  })
})

describe("how far back an account can be set to read", () => {
  const NOT_SET_UP = { source: "fixture", configured: false, since: null }
  const REACH = new Date(NOW.getTime() - 90 * 86_400_000).toISOString()

  it("offers the last twelve months first, then everything, to an account that is not set up: twelve months are 365 days of 86,400,000 ms", () => {
    const now = new Date("2026-12-06T09:00:00.000Z")

    expect(sinceChoices(NOT_SET_UP, now)).toEqual([
      { id: "year", label: "The last twelve months", since: "2025-12-06T09:00:00.000Z" },
      { id: "everything", label: "Everything", since: null }
    ])
    expect(sinceChoices(NOT_SET_UP, new Date(now.getTime() + 1))[0].since).toBe("2025-12-06T09:00:00.001Z")
    // Days, and not the calendar's year: behind a 29 February the same day of the year before lies 366 days back.
    expect(sinceChoices(NOT_SET_UP, new Date("2028-12-06T09:00:00.000Z"))[0].since).toBe("2027-12-07T09:00:00.000Z")
    expect(FIRST_READ_DAYS).toBe(365)
    expect(now.getTime() - Date.parse("2025-12-06T09:00:00.000Z")).toBe(365 * 86_400_000)
  })

  // A time that does not exist, or one in another form, is refused where a request crosses the socket.
  it("writes that time in the form the protocol takes", () => {
    const requests = [sinceChoices(NOT_SET_UP, NOW), sinceChoices({ source: "fixture", configured: true, since: at(2025, 12, 6) }, NOW)]
      .flat()
      .map(({ since }) => ({ accountId: "01JABCDEFGHJKMNPQRSTVWXYZ0", containers: ["team"], since }))

    expect(requests.map(({ since }) => since)).toEqual([
      new Date(NOW.getTime() - 365 * 86_400_000).toISOString(),
      null,
      at(2025, 12, 6),
      null
    ])
    expect(requests.map((request) => METHODS["sources.configure"].params.parse(request))).toEqual(requests)
  })

  it("offers an account that is set up what it has, by its date, then everything read again from the start", () => {
    const since = at(2025, 12, 6)

    expect(sinceChoices({ source: "fixture", configured: true, since }, NOW)).toEqual([
      { id: "kept", label: "From December 6, 2025, as now", since },
      { id: "everything", label: "Everything, read again from the start", since: null }
    ])
    // A day of this year is said without the year, and this very day by its date: "Today" begins a line, and stands in no sentence.
    expect(sinceChoices({ source: "fixture", configured: true, since: at(2026, 3, 1) }, NOW)[0].label).toBe("From March 1, as now")
    expect(sinceChoices({ source: "fixture", configured: true, since: at(2026, 12, 6) }, NOW)[0].label).toBe("From December 6, as now")
  })

  it("offers everything alone to an account that reads everything", () => {
    expect(sinceChoices({ source: "fixture", configured: true, since: null }, NOW)).toEqual([
      { id: "everything", label: "Everything", since: null }
    ])
  })

  // The core reads Slack no further back than 90 days, and reads an account again from the start only where the time it was set
  // to read from lies later than that: at 90 days exactly nothing is read again.
  it("names in Slack's choice of everything the 90 days it reads, and whether that reads the account again from the start", () => {
    const inside = new Date(Date.parse(REACH) + 1).toISOString()

    expect(NOW.getTime() - Date.parse(REACH)).toBe(90 * 86_400_000)
    expect(sinceChoices({ source: "slack", configured: true, since: REACH }, NOW)).toEqual([
      { id: "kept", label: "From September 7, as now", since: REACH },
      { id: "everything", label: "The last 90 days, nothing read again", since: null }
    ])
    expect(sinceChoices({ source: "slack", configured: true, since: inside }, NOW)).toEqual([
      { id: "kept", label: "From September 7, as now", since: inside },
      { id: "everything", label: "The last 90 days, read again from the start", since: null }
    ])
    expect(sinceChoices({ source: "slack", configured: true, since: at(2025, 12, 6) }, NOW)).toEqual([
      { id: "kept", label: "From December 6, 2025, as now", since: at(2025, 12, 6) },
      { id: "everything", label: "The last 90 days, nothing read again", since: null }
    ])
  })

  it("offers Slack what it offers any source before it is set up, and once it reads everything", () => {
    expect(sinceChoices({ source: "slack", configured: false, since: null }, NOW)).toEqual([
      { id: "year", label: "The last twelve months", since: new Date(NOW.getTime() - 365 * 86_400_000).toISOString() },
      { id: "everything", label: "Everything", since: null }
    ])
    expect(sinceChoices({ source: "slack", configured: true, since: null }, NOW)).toEqual([
      { id: "everything", label: "Everything", since: null }
    ])
  })

  it("knows a reach for Slack alone, the 90 days the core reads it back", () => {
    expect(sourceKind("slack")?.reachDays).toBe(90)
    expect(SOURCE_NAMES.filter((name) => sourceKind(name)?.reachDays !== undefined)).toEqual(["slack"])
  })

  // The core refuses any time for a folder, which is read whole: its manifest, and with it the ids of moved files, would go.
  it("offers only everything as how far back for a folder", () => {
    const everything = [{ id: "everything", label: "Everything", since: null }]

    expect(sinceChoices({ source: "localfs", configured: false, since: null }, NOW)).toEqual(everything)
    expect(sinceChoices({ source: "localfs", configured: true, since: null }, NOW)).toEqual(everything)
    expect(SOURCE_NAMES.filter((name) => sourceKind(name)?.since === false)).toEqual(["localfs"])
  })
})

describe("the containers a form sends for an account to read", () => {
  it("is the ticked ids in the check's order, and none the last check did not offer", () => {
    const offered = [{ id: "b" }, { id: "a" }]

    expect(chosenContainers(offered, new Set(["a", "gone", "b"]))).toEqual(["b", "a"])
    expect(chosenContainers(offered, new Set(["a"]))).toEqual(["a"])
    expect(chosenContainers(offered, new Set(["gone"]))).toEqual([])
    expect(chosenContainers(offered, new Set())).toEqual([])
  })
})

describe("the containers chosen earlier that the credential is offered no more", () => {
  /** A check that passed and offered the containers of these ids. */
  const offering = (...ids: string[]): Source["check"] =>
    checked(answered({ containers: ids.map((id) => ({ id, name: `Team ${id}`, visibility: "public" as const })) }))

  it("says nothing while every chosen container is still offered, and counts those that are not: one, two, and 1,000 with its thousands set apart", () => {
    const thousand = Array.from({ length: 1_000 }, (_, index) => `gone-${index}`)

    expect(droppedInWords({ source: "linear", containers: ["a", "b"], check: offering("b", "a", "c") })).toBeNull()
    expect(droppedInWords({ source: "linear", containers: [], check: offering("a") })).toBeNull()
    expect(droppedInWords({ source: "linear", containers: ["a", "b"], check: offering("a") })).toBe(
      "1 chosen earlier is not offered by the credential now. Saving leaves it out."
    )
    expect(droppedInWords({ source: "linear", containers: ["a", "b", "c"], check: offering("a") })).toBe(
      "2 chosen earlier are not offered by the credential now. Saving leaves them out."
    )
    expect(droppedInWords({ source: "linear", containers: ["a", ...thousand], check: offering("a") })).toBe(
      "1,000 chosen earlier are not offered by the credential now. Saving leaves them out."
    )
  })

  it("counts every chosen one when the last check offered nothing or there is none", () => {
    const two = "2 chosen earlier are not offered by the credential now. Saving leaves them out."

    expect(droppedInWords({ source: "linear", containers: ["a", "b"], check: offering() })).toBe(two)
    expect(droppedInWords({ source: "linear", containers: ["a", "b"], check: checked(null, "unavailable") })).toBe(two)
    expect(droppedInWords({ source: "linear", containers: ["a", "b"], check: null })).toBe(two)
  })

  // A part of a folder read in parts that is gone is offered no more.
  it("speaks of the folder as it is now, and not of a credential, for an account that reads a folder", () => {
    expect(droppedInWords({ source: "localfs", containers: ["top", "dir-12"], check: offering("dir-12", "top", "dir-13") })).toBeNull()
    expect(droppedInWords({ source: "localfs", containers: ["top", "dir-12"], check: offering("top", "dir-13") })).toBe(
      "1 chosen earlier is not offered for the folder as it is now. Saving leaves it out."
    )
    expect(droppedInWords({ source: "localfs", containers: ["top", "dir-12", "dir-13"], check: offering("top") })).toBe(
      "2 chosen earlier are not offered for the folder as it is now. Saving leaves them out."
    )
  })

  // The core refuses to move a folder between whole and parts, so such a form could only end in a refusal.
  it("says in the form's place that a folder offered only the other way than it is read, whole or in parts, is removed and added again", () => {
    expect(otherWayInWords({ source: "localfs", containers: ["."], check: offering("top", "dir-12") })).toBe(
      "This folder was set up to be read whole, and it is now too large for that. To choose its folders one by one, remove it and add it again."
    )
    expect(otherWayInWords({ source: "localfs", containers: ["top", "dir-12"], check: offering(".") })).toBe(
      "This folder was set up to be read in parts, and it is now small enough to read whole. To read it whole, remove it and add it again."
    )
    // Offered the way it is read, or not read yet, a folder's form lists what is offered.
    expect(otherWayInWords({ source: "localfs", containers: ["."], check: offering(".") })).toBeNull()
    expect(otherWayInWords({ source: "localfs", containers: ["dir-12"], check: offering("top", "dir-13") })).toBeNull()
    expect(otherWayInWords({ source: "localfs", containers: [], check: offering("top", "dir-12") })).toBeNull()
    expect(otherWayInWords({ source: "localfs", containers: [], check: offering(".") })).toBeNull()
    // Nothing offered has words of its own, and another source's ids are its own.
    expect(otherWayInWords({ source: "localfs", containers: ["."], check: offering() })).toBeNull()
    expect(otherWayInWords({ source: "linear", containers: ["."], check: offering("a") })).toBeNull()
  })
})

describe("what the form that chooses what an account reads says", () => {
  it("says that leaving one out erases nothing", () => {
    expect(leftOutInWords()).toBe("Leaving one out stops its reading. What Kuroko already read from it stays until you remove the account.")
  })

  it("says what to do when the credential can read nothing yet, in the source's own word for what it reads", () => {
    expect(nothingOfferedInWords("fixture")).toBe(
      "This credential can read no streams yet. Give it access at the source, then check again."
    )
    // A source this build has no connector for, and a name every object inherits.
    expect(nothingOfferedInWords("meeting")).toBe("This credential can read no parts yet. Give it access at the source, then check again.")
    expect(nothingOfferedInWords("constructor")).toBe(
      "This credential can read no parts yet. Give it access at the source, then check again."
    )
  })

  // A folder past what is read whole offers its own files and the folders inside it: one with neither offers nothing.
  it("says that a folder holds nothing Kuroko reads, and not that a credential can read nothing", () => {
    expect(nothingOfferedInWords("localfs")).toBe(
      "This folder holds nothing Kuroko reads yet. Put a Markdown, text or PDF file in it, then press Check the folder."
    )
  })
})

describe("what a source holds, in words", () => {
  it("is its events and its chunks, with their thousands set apart", () => {
    expect(holdingsInWords({ events: 54, chunks: 33 })).toBe("54 events · 33 chunks")
    expect(holdingsInWords({ events: 1_204_310, chunks: 98_765 })).toBe("1,204,310 events · 98,765 chunks")
  })

  it("says one of each as one, and none as none", () => {
    expect(holdingsInWords({ events: 1, chunks: 1 })).toBe("1 event · 1 chunk")
    expect(holdingsInWords({ events: 0, chunks: 0 })).toBe("0 events · 0 chunks")
  })
})

describe("the items of a source that could not be read, in words", () => {
  it("are not spoken of when there are none", () => {
    expect(failuresInWords(0)).toBeNull()
  })

  it("are counted: one, or how many", () => {
    expect([1, 2, 1_200].map(failuresInWords)).toEqual([
      "1 item could not be read",
      "2 items could not be read",
      "1,200 items could not be read"
    ])
  })
})

describe("about how long a read has left, in words", () => {
  it("is less than a minute up to 59,999 ms, and a minute from 60,000", () => {
    expect([0, 59_999, 60_000].map(timeLeftInWords)).toEqual(["less than a minute left", "less than a minute left", "about 1 minute left"])
  })

  it("is the nearest minute below the hour, and the nearest hour from 59.5 minutes", () => {
    expect([89_999, 90_000, 3_569_999, 3_570_000].map(timeLeftInWords)).toEqual([
      "about 1 minute left",
      "about 2 minutes left",
      "about 59 minutes left",
      "about 1 hour left"
    ])
  })

  it("is the nearest hour below the day, and the nearest day from 23.5 hours, with its thousands set apart", () => {
    expect([5_399_999, 5_400_000, 84_599_999, 84_600_000, 129_600_000, 86_400_000_000].map(timeLeftInWords)).toEqual([
      "about 1 hour left",
      "about 2 hours left",
      "about 23 hours left",
      "about 1 day left",
      "about 2 days left",
      "about 1,000 days left"
    ])
  })
})

describe("a share of a read as a percent", () => {
  // A share times 100 can fall a hair short of the whole number it is: 0.57 makes 56.99999999999999.
  it("is the nearest whole percent", () => {
    expect([0, 0.004, 0.42, 0.57].map(percentDone)).toEqual([0, 0, 42, 57])
  })

  it("is 100 only once the read is done", () => {
    expect([0.994, 0.996, 1].map(percentDone)).toEqual([99, 99, 100])
  })
})

describe("what an account's row says of its read from the start", () => {
  it("says how far it has got and about how long it has left", () => {
    expect(readingInWords({ fraction: 0.42, leftMs: 480_000 })).toBe("Reading: 42% done, about 8 minutes left")
  })

  it("says that the time left is being worked out until the core knows it", () => {
    expect(readingInWords({ fraction: 0.42, leftMs: null })).toBe("Reading: 42% done, working out the time left")
  })

  // Some sources never tell how far a read has got: the words then promise no time left either.
  it("says only that it reads where the core cannot tell how far it has got", () => {
    expect(readingInWords({ fraction: null, leftMs: null })).toBe("Reading")
    expect(readingInWords({ fraction: null, leftMs: 30_000 })).toBe("Reading: less than a minute left")
  })
})

describe("what an account's row says of the work that makes its first read searchable", () => {
  it("says how far it has got and about how long it has left, or that the time left is being worked out", () => {
    expect(preparingInWords({ fraction: 0.75, leftMs: 60_000, held: null })).toBe("Getting ready for search: 75% done, about 1 minute left")
    expect(preparingInWords({ fraction: 0, leftMs: null, held: null })).toBe("Getting ready for search: 0% done, working out the time left")
  })

  // A hold leaves no time to say: the work waits for the cap, a price or the meeting's end, and for no pace.
  it("says why it waits, and what to do where the user can do something", () => {
    const held = (hold: "over_cap" | "unpriced_model" | "meeting") => preparingInWords({ fraction: 0.5, leftMs: null, held: hold })
    expect(held("over_cap")).toBe(
      "Getting ready for search: 50% done. Paused: what Kuroko did by itself in the last 24 hours reached the cap. Usage says more."
    )
    expect(held("unpriced_model")).toBe(
      "Getting ready for search: 50% done. Paused: Kuroko has no price for a model it uses. Under Models, choose Default."
    )
    expect(held("meeting")).toBe("Getting ready for search: 50% done. Paused until the meeting ends.")
  })
})

describe("when a stream was last read", () => {
  const now = new Date(2026, 11, 5, 15, 30)

  it("is the day in words and the time of day, by this machine's clock", () => {
    expect(lastReadInWords(at(2026, 12, 5, 9, 2), now)).toMatch(/^Today, 9:02\sAM$/)
    expect(lastReadInWords(at(2026, 12, 4, 16, 40), now)).toMatch(/^Yesterday, 4:40\sPM$/)
    expect(lastReadInWords(at(2026, 12, 1, 12, 0), now)).toMatch(/^Tuesday, December 1, 12:00\sPM$/)
    expect(lastReadInWords(at(2025, 12, 28, 8, 15), now)).toMatch(/^Sunday, December 28, 2025, 8:15\sAM$/)
  })

  // No run has read it to its end: one is under way, each one failed, or its events are handed to the core as they come.
  it("is not yet, for a stream no run has read through", () => {
    expect(lastReadInWords(null, now)).toBe("Not read through yet")
  })
})

describe("that a stream's last run failed", () => {
  it("is said with the core's code for it, which is all the core gives", () => {
    expect(runFailureInWords("rate_limited")).toBe("The last run failed (rate_limited)")
  })

  it("is not said of a stream whose last run did not", () => {
    expect(runFailureInWords(null)).toBeNull()
  })

  // Reading it again fails the same way: a folder added again is offered as its top-level folders, one stream each.
  it("words too_many_files as what to do about it", () => {
    expect(runFailureInWords("too_many_files")).toBe(
      "The folder holds more than 50,000 files to read. Remove it and add it again to choose its folders one by one."
    )
  })
})

describe("what a stream's row says of its last look for deleted items", () => {
  it("says that the last look for deleted items failed, with the core's code", () => {
    expect(sweepFailureInWords(GIVEN_UP_SWEEP)).toBe(
      "The last look for deleted items failed (stream_gone): what was deleted at the source may still show here"
    )
  })

  it("says nothing of a stream whose last look did not fail", () => {
    expect(sweepFailureInWords(null)).toBeNull()
  })
})

describe("what a row says of a stream whose sweep is held", () => {
  const TEAM = { id: "5b1f7c1e-2d3a-4e6f-8a9b-0c1d2e3f4a5b", name: "Engineering (ENG)" }
  const STREAM = `issues:${TEAM.id}`

  it("says how many of a stream's items were not listed, and that nothing was changed", () => {
    expect(sweepHeldInWords({ stream: STREAM, sweepHeld: { ...HELD_SWEEP, missing: 21, of: 104 } }, [TEAM])).toBe(
      "issues:Engineering (ENG): 21 of the 104 items Kuroko holds were not among those the source lists now, so nothing was changed."
    )
  })

  it("counts as the panel counts", () => {
    expect(sweepHeldInWords({ stream: STREAM, sweepHeld: { ...HELD_SWEEP, missing: 1_204, of: 5_000 } }, [TEAM])).toBe(
      "issues:Engineering (ENG): 1,204 of the 5,000 items Kuroko holds were not among those the source lists now, so nothing was changed."
    )
  })

  it("says nothing of a stream no sweep waits for", () => {
    expect(sweepHeldInWords({ stream: STREAM, sweepHeld: null }, [TEAM])).toBeNull()
  })
})

describe("a stream's name, as its row shows it", () => {
  const TEAM = { id: "5b1f7c1e-2d3a-4e6f-8a9b-0c1d2e3f4a5b", name: "Engineering (ENG)" }
  // The first one's id begins the second one's.
  const REPOSITORIES = [
    { id: "700", name: "acme/gears" },
    { id: "7001", name: "acme/widgets" }
  ]

  it("puts a team's name in the place of its id", () => {
    expect(streamInWords(`issues:${TEAM.id}`, [TEAM])).toBe("issues:Engineering (ENG)")
  })

  it("puts a repository's name in the place of its id", () => {
    expect(streamInWords("7001/review_comments", REPOSITORIES)).toBe("acme/widgets/review_comments")
  })

  it("leaves an id that only begins another part", () => {
    expect(streamInWords("700/issues", REPOSITORIES)).toBe("acme/gears/issues")
    expect(streamInWords("7001/issues", REPOSITORIES)).toBe("acme/widgets/issues")
    expect(streamInWords("70/issues", REPOSITORIES)).toBe("70/issues")
  })

  it("leaves a name with no container, and every name when nothing was offered", () => {
    const sample = ["docs", "github", "linear", "meetings", "people", "slack"]

    expect(streamInWords("people", [TEAM, ...REPOSITORIES])).toBe("people")
    expect(sample.map((stream) => streamInWords(stream, []))).toEqual(sample)
    // A container that the credential is offered no more is named by its id.
    expect(streamInWords(`issues:${TEAM.id}`, REPOSITORIES)).toBe(`issues:${TEAM.id}`)
  })
})

describe("how far behind a stream is, in words", () => {
  it("says nothing of a lag under an hour: nothing at 3,599,999 ms, and 1 h behind at 3,600,000", () => {
    expect(lagInWords(0)).toBeNull()
    expect(lagInWords(3_599_999)).toBeNull()
    expect(lagInWords(3_600_000)).toBe("1 h behind")
  })

  it("counts whole hours: 1 h behind at 7,199,999 and 2 h behind at 7,200,000", () => {
    expect(lagInWords(7_199_999)).toBe("1 h behind")
    expect(lagInWords(7_200_000)).toBe("2 h behind")
  })

  it("is 23 h behind at 86,399,999 and 1 day behind at 86,400,000", () => {
    expect(lagInWords(86_399_999)).toBe("23 h behind")
    expect(lagInWords(86_400_000)).toBe("1 day behind")
  })

  it("is 2 days behind at 172,800,000, and sets the thousands of its days apart", () => {
    expect(lagInWords(172_799_999)).toBe("1 day behind")
    expect(lagInWords(172_800_000)).toBe("2 days behind")
    expect(lagInWords(1_000 * 86_400_000)).toBe("1,000 days behind")
  })

  it("says nothing of a stream the core gives no lag for", () => {
    expect(lagInWords(null)).toBeNull()
  })
})

describe("what a stream's row says beside when it was last read", () => {
  type Reading = Pick<SourceStream, "reading" | "lagMs" | "limitedUntil" | "setAside">

  /**
   * What is said of a stream that is read through, with no lag, no limit and nothing set aside unless the test says more, a
   * time's blank made a plain one.
   */
  function facts(more: Partial<Reading>, status: Source["status"] = "connected"): string[] {
    const stream = { reading: null, lagMs: 0, limitedUntil: null, setAside: 0, ...more }
    return streamFactsInWords(stream, { status }, NOW).map((fact) => fact.replace(/\s/g, " "))
  }

  it("says nothing of the lag of an account that is paused", () => {
    expect(facts({ lagMs: 259_200_000 }, "paused")).toEqual([])
    expect(facts({ lagMs: 259_200_000 })).toEqual(["3 days behind"])
    expect(facts({ lagMs: 259_200_000 }, "error")).toEqual(["3 days behind"])
  })

  it("says until when reading is limited by the time alone on this day, and with the date on another, and never who limits it", () => {
    const today = facts({ limitedUntil: at(2026, 12, 6, 15, 55) })
    const tomorrow = facts({ limitedUntil: at(2026, 12, 7, 0, 5) })

    expect(today).toEqual(["Reading is limited until 3:55 PM"])
    expect(tomorrow).toEqual(["Reading is limited until December 7, 12:05 AM"])
    // The time can be a pace Kuroko keeps of its own as well as a source's refusal.
    expect([...today, ...tomorrow].filter((fact) => /refus|source/i.test(fact))).toEqual([])
  })

  it("takes this day to end at 23:59, and gives the date from 00:00 of the next", () => {
    expect(facts({ limitedUntil: at(2026, 12, 6, 23, 59) })).toEqual(["Reading is limited until 11:59 PM"])
    expect(facts({ limitedUntil: at(2026, 12, 7, 0, 0) })).toEqual(["Reading is limited until December 7, 12:00 AM"])
  })

  // A listing read before midnight holds a limit of the day before until the section asks again.
  it("takes this day to begin at 00:00, and gives the date up to 23:59 of the day before", () => {
    expect(facts({ limitedUntil: at(2026, 12, 6, 0, 0) })).toEqual(["Reading is limited until 12:00 AM"])
    expect(facts({ limitedUntil: at(2026, 12, 5, 23, 59) })).toEqual(["Reading is limited until December 5, 11:59 PM"])
  })

  it("says the limit of an account that is paused as of any other", () => {
    expect(facts({ limitedUntil: at(2026, 12, 6, 15, 55) }, "paused")).toEqual(["Reading is limited until 3:55 PM"])
  })

  it("counts what is set aside: nothing for 0, one, two, and 1,000 with its thousands set apart", () => {
    expect([0, 1, 2, 1_000].map((setAside) => facts({ setAside }))).toEqual([
      [],
      ["1 item set aside to be read again"],
      ["2 items set aside to be read again"],
      ["1,000 items set aside to be read again"]
    ])
  })

  it("says how far a read from the start has got, and its time left once known, where the core can tell", () => {
    expect(facts({ reading: { fraction: 0.4, leftMs: 120_000 } })).toEqual(["40% read, about 2 minutes left"])
    expect(facts({ reading: { fraction: 0.4, leftMs: null } })).toEqual(["40% read"])
    expect(facts({ reading: { fraction: null, leftMs: null } })).toEqual([])
  })

  it("gives the facts in one order: the read from the start, the lag, the limit, what is set aside", () => {
    const reading = { fraction: 0.4, leftMs: null }
    expect(facts({ reading, lagMs: 7_200_000, limitedUntil: at(2026, 12, 6, 15, 55), setAside: 3 })).toEqual([
      "40% read",
      "2 h behind",
      "Reading is limited until 3:55 PM",
      "3 items set aside to be read again"
    ])
  })

  it("has no fact for a stream of an account the core does not run", () => {
    expect(streamFactsInWords(NOT_RUN, { status: "connected" }, NOW)).toEqual([])
  })
})

/** Lets everything that promises already settled have set off run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** The section's call, which the test answers when it chooses, as the bridge would. */
function call() {
  let resolve: (reply: CoreCallReply<"sources.list">) => void = () => {}
  const query = new CoreQuery<"sources.list">(() => new Promise((answer) => (resolve = answer)))
  query.coreIs("ready")
  async function answer(reply: CoreCallReply<"sources.list">): Promise<void> {
    resolve(reply)
    await settle()
  }
  return { query, answer }
}

/** A copy of a repository's code that is whole, as the core lists it. */
const CODE_COPY = { container: "7001", committedAt: at(2026, 12, 6), files: 1_270, checkedAt: null, reading: null, error: null }

describe("what a row says of the copy of a repository's code", () => {
  const said = (more: Partial<Source["code"][number]>): CredentialWords => {
    const { words, wrong } = codeCopyInWords({ ...CODE_COPY, ...more }, NOW)
    return { words: words.replace(/\s/g, " "), wrong }
  }

  it("counts its files, with when the commit it holds was made", () => {
    expect(said({})).toEqual({ words: "1,270 files · last commit: Today, 9:00 AM", wrong: false })
  })

  it("says how far its reading has got while a newer commit is read, and that there is none yet", () => {
    expect(said({ reading: { done: 1_100, total: 1_925 } })).toEqual({ words: "1,100 of 1,925 files read", wrong: false })
    expect(said({ committedAt: null, files: 0 })).toEqual({ words: "Nothing is committed yet", wrong: false })
  })

  it.each([
    ["forbidden", "Kuroko may not read this code. Give the token the Contents permission, read-only, then press Read again."],
    ["too_large", "This repository holds more code than Kuroko reads, so its code is left out."],
    ["ECONNRESET", "The last run failed (ECONNRESET)"]
  ])("says that something is wrong when its last read failed, and what to do where that is known: %s", (error, words) => {
    expect(said({ error, reading: { done: 1, total: 2 } })).toEqual({ words, wrong: true })
  })
})

describe("the switch for the code", () => {
  it("is shown once a GitHub account that Kuroko reads itself is set up, and for no other source", () => {
    const github = source("acct-code", { source: "github", managed: true, configured: true })

    expect(holdsCode([])).toBe(false)
    expect(holdsCode([source("acct-tickets", { source: "linear", managed: true, configured: true })])).toBe(false)
    expect(holdsCode([{ ...github, configured: false }])).toBe(false)
    expect(holdsCode([{ ...github, managed: false }])).toBe(false)
    expect(holdsCode([source("acct-tickets", { source: "linear", managed: true, configured: true }), github])).toBe(true)
  })

  it("says what is kept on this Mac, what is sent and to whom, what it needs, and what turning it off erases", () => {
    const words = codeSwitchInWords()

    expect(words).toContain("keeps a copy of the main branch of each GitHub repository you chose on this Mac")
    expect(words).toContain("sends your answer models the pieces of code it looks at")
    expect(words).toContain("It needs an OpenAI model for Deep answers, and a token with the Contents permission, read-only.")
    expect(words).toContain("Turning it off erases the copies.")
  })
})

describe("what the Sources section has of its call", () => {
  const now = new Date(2026, 11, 5, 15, 30)
  const SAMPLE = source("fixture-small", {
    label: "small",
    events: 54,
    chunks: 33,
    failures: 2,
    streams: [
      { stream: "docs", lastOkAt: at(2026, 12, 5, 12, 10), lastError: null, ...NOT_RUN },
      { stream: "github", lastOkAt: at(2026, 12, 4, 8, 0), lastError: "rate_limited", ...NOT_RUN },
      { stream: "slack", lastOkAt: null, lastError: null, ...NOT_RUN }
    ]
  })

  it("is each source the core lists, in the core's order, put into words", async () => {
    const { query, answer } = call()
    expect(unreadOf(RUNNING, query.answer())).toEqual({ kind: "loading", words: "Loading…" })

    await answer({ ok: true, result: listed(SAMPLE, source("meetings", { source: "meeting", label: "Meetings", status: "paused" })) })

    expect(unreadOf(RUNNING, query.answer())).toBeNull()
    const shown = (query.answer().data?.accounts ?? []).map((account) => ({
      name: `${account.label} (${account.source})`,
      state: sourceStateInWords(account.status),
      holds: holdingsInWords(account),
      failures: failuresInWords(account.failures),
      streams: account.streams.map(({ stream, lastOkAt, lastError }) =>
        [stream, lastReadInWords(lastOkAt, now), runFailureInWords(lastError)].join(" | ").replace(/\s/g, " ")
      )
    }))
    expect(shown).toEqual([
      {
        name: "small (fixture)",
        state: "Connected",
        holds: "54 events · 33 chunks",
        failures: "2 items could not be read",
        streams: [
          "docs | Today, 12:10 PM | ",
          "github | Yesterday, 8:00 AM | The last run failed (rate_limited)",
          "slack | Not read through yet | "
        ]
      },
      { name: "Meetings (meeting)", state: "Paused", holds: "0 events · 0 chunks", failures: null, streams: [] }
    ])
  })

  it("is no source at all for a core that has none, which is an answer and no longer loading", async () => {
    const { query, answer } = call()

    await answer({ ok: true, result: listed() })

    expect(unreadOf(RUNNING, query.answer())).toBeNull()
    expect(query.answer().data?.accounts).toEqual([])
  })

  it("is what went wrong, by its code, beside the sources read before", async () => {
    const { query, answer } = call()
    await answer({ ok: true, result: listed(SAMPLE) })

    query.reload()
    await answer({ ok: false, error: { code: "internal", messageKey: "errors.madeUp" } })

    expect(query.answer().data?.accounts).toHaveLength(1)
    expect(unreadOf(RUNNING, query.answer())).toEqual({
      kind: "failed",
      words: "Kuroko couldn't do that (internal). Try again in a moment."
    })
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a text in that list is one a translation can replace.
describe("every one of the panel's texts", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const told = [
      ...SOURCE_NAMES.map((name) => sourceKind(name)?.name),
      ...ACCOUNT_SHAPE.status.options.map(sourceStateInWords),
      accountStateInWords({ source: "linear", managed: true, configured: false, status: "connected" }),
      failuresInWords(1),
      lastReadInWords(null, new Date(2026, 11, 5, 15, 30)),
      ...Object.values(LINES).map(({ words }) => words),
      ...Object.values(SIGNED_IN_LINES).map(({ words }) => words),
      whenReadInWords({ source: "google" }),
      ...Object.values(FOLDER_LINES).map(({ words }) => words),
      ...["other_identity", "auth_failed", "forbidden"].map((problem) => candidateInWords(refused(problem))),
      accountFailureInWords({ code: "conflict" }),
      accountFailureInWords({ code: "not_found" }),
      credentialReplyInWords({ ok: true, saved: true, inUse: true }).words,
      credentialReplyInWords({ ok: true, saved: true, inUse: false }).words,
      ...SOURCE_NAMES.map((name) => sourceKind(name)?.containers),
      ...SOURCE_NAMES.flatMap((name) => Object.values(sourceKind(name)?.secrets ?? {})),
      ...SOURCE_NAMES.map((name) => sourceKind(name)?.credential),
      sourceKind("notion")?.notice?.text,
      sourceKind("notion")?.notice?.agreement,
      connectingInWords(),
      ...sinceChoices({ source: "fixture", configured: false, since: null }, NOW).map(({ label }) => label),
      sinceChoices({ source: "fixture", configured: true, since: at(2025, 12, 6) }, NOW)[1].label,
      leftOutInWords(),
      droppedInWords({ source: "linear", containers: ["gone"], check: null }),
      droppedInWords({ source: "localfs", containers: ["gone"], check: null }),
      nothingOfferedInWords("localfs"),
      ...[
        [".", "top"],
        ["top", "."]
      ].map(([read, offered]) =>
        otherWayInWords({
          source: "localfs",
          containers: [read],
          check: checked(answered({ containers: [{ id: offered, name: "Notes", visibility: "private" }] }))
        })
      ),
      lagInWords(86_400_000),
      streamFactsInWords({ ...NOT_RUN, setAside: 1 }, { status: "connected" }, NOW)[0],
      SWEEP_HELD_IN_WORDS,
      runFailureInWords("too_many_files"),
      ...["forbidden", "too_large"].map((error) => codeCopyInWords({ ...CODE_COPY, error }, NOW).words),
      codeCopyInWords({ ...CODE_COPY, committedAt: null }, NOW).words,
      codeSwitchInWords(),
      // What the switch for the code and the table of its copies are called are the section's own.
      "Answer from the code",
      "Code",
      "Copy on this Mac",
      // What a row's buttons are called, and what it says once a read or the missing items were asked for, are the row's own.
      "Check the credential",
      "Check the folder",
      "Pause",
      "Read again",
      "Resume",
      "Ask about the missing items",
      "Choose what to read…",
      "Asked to read again.",
      "Asking the source about the missing items.",
      "Remove…",
      "Keep it",
      "Remove {label}",
      // So are the words of the form that chooses what an account reads.
      "What {label} reads",
      "Private",
      "Direct messages",
      "How far back",
      "Start reading",
      "Save",
      "Saved.",
      // So are the words of the form that adds a source, and what the section says while none is connected.
      "Add a source",
      "Source",
      "Name",
      "Paste the {secret}",
      "Add",
      "The folder's name",
      "Choose a folder…",
      "No source is connected yet. Add one below.",
      // So are the words of the form that connects Google, and what it says of a sign-in that connected nothing.
      "Connect Google",
      "Connect opens Google in your browser, where you allow Kuroko to view your calendar's events. Kuroko reads them only while the meeting brief or the cue is on.",
      "Connect",
      "Waiting for Google in your browser…",
      ...SIGN_IN_FAILURES.map(signInFailureInWords),
      // What the shell says of a client it cannot take is said by the form as it is.
      "Kuroko can't use that as a client ID and secret. Paste them again as Google shows them: 1,024 characters at most each, on one line.",
      // What the shell says of a credential it cannot take is said by the form as it is.
      "Kuroko can't use that as a credential. Paste it again as the source shows it: 1,024 characters at most, on one line.",
      // So is what the vault says of a credential it could not save.
      "The credential was not saved: Kuroko could not seal it with the macOS Keychain. Unlock your keychain and let Kuroko use it, then try again.",
      "The credential was not saved: Kuroko could not write to its data folder ({code}). Check that you can write there, then try again.",
      "The credential was not saved: Kuroko cannot read vault.json in its data folder, and left that file as it is. Make it readable, or move it away to start again with nothing saved, then try again.",
      // So are the words of the form that replaces a credential, and of the button that opens it.
      "Replace the credential…",
      "Replace the credential of {label}",
      "Replace",
      "Kuroko is checking the new credential with the source. This can take a few minutes while it is reading.",
      // One with a placeholder is listed as it is written, and so is each half of what a source holds.
      "Acts as {name}",
      "1 event",
      "{count} events",
      "1 chunk",
      "{count} chunks",
      "{events} · {chunks}",
      "{count} items could not be read",
      "{day}, {time}",
      "The last run failed ({code})",
      "The credential lacks a permission Kuroko needs: {missing}. Add it at the source, then check again.",
      "The last check could not be made ({code}). Check again in a moment.",
      "The credential was to stop working on {date}. Check it, and replace it if the source refuses it.",
      "The credential stops working on {date}.",
      "The new credential could not be checked ({code}), so Kuroko kept the old one. Try again in a moment.",
      "The new credential is in use until Kuroko next starts. {why}",
      "{count} h behind",
      "{count} days behind",
      "Reading is limited until {time}",
      "Reading is limited until {date}, {time}",
      "{count} items set aside to be read again",
      "{stream}: {missing} of the {of} items Kuroko holds were not among those the source lists now, so nothing was changed.",
      "The last look for deleted items failed ({code}): what was deleted at the source may still show here",
      "From {date}, as now",
      "The last {days} days, read again from the start",
      "The last {days} days, nothing read again",
      "{count} chosen earlier are not offered by the credential now. Saving leaves them out.",
      "{count} chosen earlier are not offered for the folder as it is now. Saving leaves them out.",
      "This credential can read no {containers} yet. Give it access at the source, then check again.",
      "parts",
      "Remove {label}? What Kuroko read from it leaves search at once and is removed from Kuroko's database in the background, and an answer that quoted it loses those words as that happens, moments later. Its credential is dropped from this Mac. Kuroko's backups made before now still hold what was read until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it. Nothing changes at the source.",
      "Remove {label}? Kuroko erases its calendar rows at once, drops its credential from this Mac and asks Google to end Kuroko's access. Kuroko's backups made before now still hold calendar rows until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it.",
      "Remove {label}? Kuroko erases its calendar rows at once and drops its credential from this Mac. It cannot ask Google to end Kuroko's access, since it holds no credential for this account right now: remove Kuroko under your Google Account's third-party access. Kuroko's backups made before now still hold calendar rows until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it.",
      "Remove {label}? What Kuroko read from it leaves search at once and is removed from Kuroko's database in the background, and an answer that quoted it loses those words as that happens, moments later. Kuroko's backups made before now still hold what was read until it replaces those backups: within the hour once the removal is done, while it runs and no meeting is live, and in a second backup folder, if you named one, the next time Kuroko can reach it. Nothing changes in the folder."
    ]
    for (const text of told) expect(listed).toContain(text)
  })
})
